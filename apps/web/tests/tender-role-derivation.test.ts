/**
 * THE DEVICE READS A TENDER METHOD FROM ITS POSTING ROLE — never from the
 * synced `is_cash` / `is_on_account` columns.
 *
 * Those two are STORED GENERATED columns (migration 0020), and Postgres
 * logical replication before 18 does not publish generated columns. So every
 * tender method PowerSync streamed after its initial snapshot reached a real
 * tablet with both flags NULL. The counter read NULL as "not on account",
 * declared every credit sale IMMEDIATE, and the server — whose own answer comes
 * from `posting_role` — refused each one: "tender line 1 declares IMMEDIATE but
 * its method settles ON_ACCOUNT".
 *
 * The rest of the suite never saw it because the fixtures write the flags
 * themselves. Every test here first puts the rows into the shape replication
 * actually delivers (flags NULL), so a regression to reading the flags fails
 * here rather than at the counter.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  POSTING_ROLE_SETTLEMENT,
  TENDER_POSTING_ROLES,
  createSaleInput,
  type TenderPostingRole,
} from '@erp/contracts';
import { describe, expect, it } from 'vitest';
import type { LocalDb } from '../src/data/db';
import { addProductToCart, createCart } from '../src/data/mutations/cart';
import { checkout, SaleContextIncompleteError } from '../src/data/mutations/checkout';
import { loadActiveProducts } from '../src/data/queries/products';
import { loadReturnableSale } from '../src/data/queries/returns';
import {
  loadTenderMethods,
  tenderMethodById,
  tenderRoleFacts,
} from '../src/data/queries/tender-methods';
import { uuidv7 } from '../src/lib/uuidv7';
import { fixedHlc, provisionDevice, seedProduct, seedTenderMethods } from './helpers/fixtures';
import { openTestDb } from './helpers/node-db';

const here = path.dirname(fileURLToPath(import.meta.url));

/** The shape a tender method has after PowerSync streams it: no generated columns. */
async function asReplicationDelivers(db: LocalDb): Promise<void> {
  await db.execute('UPDATE tender_method SET is_cash = NULL, is_on_account = NULL');
}

async function deviceWithMethods() {
  const db = openTestDb();
  const d = await provisionDevice(db);
  const methods = await seedTenderMethods(db);
  await db.execute(
    `INSERT INTO tender_method (id, tenant_id, code, name, posting_role, is_cash, is_on_account,
                                requires_reference, is_active, sort_order, hlc, updated_at)
     VALUES (?, NULL, 'T-40', 'Wire', 'BANK', NULL, NULL, 0, 1, 40, NULL, NULL)`,
    [uuidv7()],
  );
  await asReplicationDelivers(db);
  return { db, d, methods };
}

async function cart(db: LocalDb, priceListId: string): Promise<string> {
  const p = await seedProduct(db, { code: 'P-1', name: 'Bag', unitPriceE4: 55_000_000n, priceListId });
  const cartId = await createCart(db);
  const row = (await loadActiveProducts(db)).find((x) => x.id === p.id)!;
  await addProductToCart(db, cartId, row);
  return cartId;
}

/** A sale the server has priced and echoed back, paid wholly by `methodId`. */
async function syncedSale(db: LocalDb, key: string, methodId: string, totalMinor: bigint): Promise<string> {
  const serverId = `srv-${key}`;
  await db.execute(
    `INSERT INTO sale (id, write_id, location_id, receipt_no, business_date, cash_session_id, currency_code, money_scale,
                       subtotal_net_minor, discount_minor, tax_total_minor, total_minor)
     VALUES (?, ?, NULL, 'R-1', '2026-12-01', 'tuesday', 'XTS', 100, ?, 0, 0, ?)`,
    [serverId, key, totalMinor.toString(), totalMinor.toString()],
  );
  await db.execute(
    `INSERT INTO sale_tender (id, sale_id, seq, method_id, amount_minor, location_id) VALUES (?, ?, 1, ?, ?, NULL)`,
    [`${serverId}-tn`, serverId, methodId, totalMinor.toString()],
  );
  return serverId;
}

describe('tender methods are read from posting_role, as replication delivers them', () => {
  it('every role is read the way the server reads it, with the generated flags NULL', async () => {
    const { db } = await deviceWithMethods();
    const roles = new Map(
      (await db.getAll('SELECT id, posting_role FROM tender_method')).map((r) => [String(r['id']), String(r['posting_role'])]),
    );
    const methods = await loadTenderMethods(db);
    expect(methods).toHaveLength(4);
    for (const m of methods) {
      const role = roles.get(m.id) as TenderPostingRole;
      expect(m.settlement).toBe(POSTING_ROLE_SETTLEMENT[role]);
      expect(m.isCash).toBe(role === 'TILL_CASH');
      expect(m.isOnAccount).toBe(role === 'AR_TRADE');
    }
    // The case that was refused: the account method declares ON_ACCOUNT.
    expect(methods.filter((m) => m.settlement === 'ON_ACCOUNT')).toHaveLength(1);
    expect(methods.filter((m) => m.isCash)).toHaveLength(1);
  });

  it('ignores the flags even when they are present and WRONG — the role decides', async () => {
    const { db, methods } = await deviceWithMethods();
    await db.execute('UPDATE tender_method SET is_on_account = 0, is_cash = 1 WHERE id = ?', [methods.account.id]);
    await db.execute('UPDATE tender_method SET is_cash = 1, is_on_account = 1 WHERE id = ?', [methods.wallet.id]);
    const account = await tenderMethodById(db, methods.account.id);
    const wallet = await tenderMethodById(db, methods.wallet.id);
    expect(account).toMatchObject({ isCash: false, isOnAccount: true, settlement: 'ON_ACCOUNT' });
    expect(wallet).toMatchObject({ isCash: false, isOnAccount: false, settlement: 'IMMEDIATE' });
  });

  it('never offers a method whose role the contract does not know — it cannot state its settlement', async () => {
    const { db } = await deviceWithMethods();
    const odd = uuidv7();
    await db.execute(
      `INSERT INTO tender_method (id, tenant_id, code, name, posting_role, is_cash, is_on_account,
                                  requires_reference, is_active, sort_order, hlc, updated_at)
       VALUES (?, NULL, 'T-99', 'Odd', 'SALES_REVENUE', NULL, NULL, 0, 1, 99, NULL, NULL)`,
      [odd],
    );
    expect((await loadTenderMethods(db)).map((m) => m.id)).not.toContain(odd);
    expect(await tenderMethodById(db, odd)).toBeNull();
    expect(tenderRoleFacts(null)).toBeNull();
    expect(tenderRoleFacts(undefined)).toBeNull();
  });
});

describe('the sale the counter sends — the refused case', () => {
  it('a credit sale declares ON_ACCOUNT, still needs a customer, and puts nothing in the drawer', async () => {
    const { db, d, methods } = await deviceWithMethods();
    const cartId = await cart(db, d.priceListId);
    const account = await tenderMethodById(db, methods.account.id);
    const tenders = [{ method: account!, amountMinor: null }];

    await expect(checkout(db, { cartId, tenders, hlc: fixedHlc() })).rejects.toThrow(SaleContextIncompleteError);

    const customerId = '018f0c4c-0000-7000-8000-0000000000c1';
    const result = await checkout(db, { cartId, tenders, hlc: fixedHlc(), customerId });
    expect(result.changeMinor).toBe(0n);
    const rows = await db.getAll('SELECT payload, CAST(drawer_minor AS TEXT) AS drawer FROM outbox');
    const payload = createSaleInput.parse(JSON.parse(String(rows[0]!['payload'])));
    expect(payload.tenders).toEqual([{ methodId: account!.id, settlement: 'ON_ACCOUNT' }]);
    expect(payload.customerId).toBe(customerId);
    expect(rows[0]!['drawer']).toBe('0');
  });

  it('a plain cash sale still finds the drawer method and the drawer gets the money', async () => {
    const { db, d, methods } = await deviceWithMethods();
    const cartId = await cart(db, d.priceListId);
    await checkout(db, { cartId, hlc: fixedHlc() });
    const rows = await db.getAll(
      'SELECT payload, CAST(total_minor AS TEXT) AS total, CAST(drawer_minor AS TEXT) AS drawer FROM outbox',
    );
    const payload = createSaleInput.parse(JSON.parse(String(rows[0]!['payload'])));
    expect(payload.tenders).toEqual([{ methodId: methods.cash.id, settlement: 'IMMEDIATE' }]);
    expect(rows[0]!['drawer']).toBe(rows[0]!['total']);
  });
});

describe('returns — where the money goes back to', () => {
  it('a synced credit sale is recognised as owed, not as drawer cash; account credits are counted', async () => {
    const { db, methods } = await deviceWithMethods();
    const key = uuidv7();
    const serverId = await syncedSale(db, key, methods.account.id, 19_389n);
    // A return already credited to the account, as the server echoes it.
    const returnId = uuidv7();
    await db.execute(`INSERT INTO sale_return (id, kind, original_sale_id) VALUES (?, 'RETURN', ?)`, [returnId, serverId]);
    await db.execute(
      `INSERT INTO sale_return_refund (id, return_id, seq, method_id, amount_minor) VALUES (?, ?, 1, ?, 5000)`,
      [uuidv7(), returnId, methods.account.id],
    );

    const sale = (await loadReturnableSale(db, key))!;
    expect(sale.tenders).toEqual([expect.objectContaining({ isOnAccount: true, isCash: false })]);
    expect(sale.onAccountMinor).toBe(19_389n);
    expect(sale.drawerCashMinor).toBe(0n);
    expect(sale.accountCreditedMinor).toBe(5_000n);
  });

  it('a synced cash sale is drawer cash, nothing owed', async () => {
    const { db, methods } = await deviceWithMethods();
    const key = uuidv7();
    await syncedSale(db, key, methods.cash.id, 19_389n);
    const sale = (await loadReturnableSale(db, key))!;
    expect(sale.drawerCashMinor).toBe(19_389n);
    expect(sale.onAccountMinor).toBe(0n);
  });
});

describe('the device and the database agree on what each role means', () => {
  it('matches migration 0020’s own definition of is_cash and is_on_account', () => {
    const sql = readFileSync(
      path.resolve(here, '../../../packages/db/migrations/0020_tender_methods_and_cash_sessions.sql'),
      'utf8',
    );
    const generatedRole = (column: string): string => {
      const m = new RegExp(`${column}\\s+boolean[^\\n]*generated always as \\(posting_role = '([A-Z_]+)'\\)`).exec(sql);
      if (m === null) throw new Error(`migration 0020 no longer defines ${column} — update this test`);
      return m[1]!;
    };
    const cashRole = generatedRole('is_cash');
    const accountRole = generatedRole('is_on_account');
    for (const role of TENDER_POSTING_ROLES) {
      expect(tenderRoleFacts(role)?.isCash).toBe(role === cashRole);
      expect(tenderRoleFacts(role)?.isOnAccount).toBe(role === accountRole);
    }
  });

  it('no client code reads the generated columns (only the schema declares them and the rehearsal seed writes them)', () => {
    const srcRoot = path.resolve(here, '../src');
    const allowed = new Set([path.join(srcRoot, 'data/schema.ts'), path.join(srcRoot, 'data/seed.ts')]);
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir)) {
        const p = path.join(dir, entry);
        if (statSync(p).isDirectory()) walk(p, out);
        else if (/\.(ts|tsx)$/.test(entry)) out.push(p);
      }
      return out;
    };
    const offenders = walk(srcRoot)
      .filter((f) => !allowed.has(f))
      .filter((f) => {
        const code = readFileSync(f, 'utf8')
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/\/\/[^\n]*/g, '');
        return /\bis_cash\b|\bis_on_account\b/.test(code);
      })
      .map((f) => path.relative(srcRoot, f));
    expect(offenders).toEqual([]);
  });
});
