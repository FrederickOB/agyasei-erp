/**
 * BOOKS, GROUP B (0041) — documents the ledger mostly works out, recorded
 * through their REAL routes and posted straight away, asserted account by
 * account against the DRAFT dev chart (seedDevLedger):
 *
 *   1200 Bank · 1300 Inventory · 1350 In transit · 1410 Credit-loss allowance
 *   1500 Input tax · 1900 Clearing · 2100 AP · 2150 GRNI · 2160 Accrued landed
 *   2200 Output tax · 2350 Net pay · 2500 Loan · 3000 Capital · 3900 RE
 *   5000 COGS · 6150 Bad debts · 6910 Tax settlement differences
 *
 * Money-touching (CLAUDE.md §2.7 category 1) and read paths (category 3):
 * every query carries a two-tenant isolation test at the bottom.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  costOfMovements,
  monthlyView,
  seedDevLedger,
  sweepGoodsReceipts,
  sweepPayroll,
  sweepSettledSales,
  uuidv7,
} from '@erp/db';
import type { VerifiedIdentity } from '../src/auth.js';
import { createApiHarness, type ApiHarness } from './util.js';

type Caller = ReturnType<ApiHarness['callerFor']>;

let h: ApiHarness;
let tenantA: string;
let tenantB: string;
let rootA: string;
let rootB: string;
let outletA: string;
let outletB: string;
let productA: string;
let uomA: string;
let productB: string;
let uomB: string;
let supplierA: string;
let supplierB: string;
let creditCustomerA: string;

let ownerA: Caller;
let ownerB: Caller;
let accountsA: { identity: VerifiedIdentity; caller: Caller };
let accountsB: { identity: VerifiedIdentity; caller: Caller };
let counterA: Caller;

const DAY = '2026-08-20';
let saleSeq = 0;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

async function linesFor(tenantId: string, sourceKind: string, sourceId: string) {
  return h.db.withTenant(tenantId, async (tx) => {
    const r = await tx.query<{ code: string; location_id: string; net: string }>(
      `select a.code, l.location_id, (sum(l.debit_minor) - sum(l.credit_minor))::text as net
         from app.journal_entry e
         join app.journal_line l on l.tenant_id = e.tenant_id and l.journal_entry_id = e.id
         join app.gl_account a on a.tenant_id = l.tenant_id and a.id = l.account_id
        where e.source_kind = $1 and e.source_id = $2 and e.status = 'posted'
        group by a.code, l.location_id order by a.code, l.location_id`,
      [sourceKind, sourceId],
    );
    const net = new Map<string, bigint>();
    for (const x of r.rows) net.set(x.code, (net.get(x.code) ?? 0n) + BigInt(x.net));
    const at = (code: string, loc: string) =>
      BigInt(r.rows.find((x) => x.code === code && x.location_id === loc)?.net ?? '0');
    return { net, at, total: r.rows.reduce((a, x) => a + BigInt(x.net), 0n) };
  });
}

async function accountId(tenantId: string, code: string): Promise<string> {
  return h.db.withTenant(tenantId, async (tx) =>
    (await tx.query<{ id: string }>(`select id from app.gl_account where code = $1`, [code])).rows[0]!.id);
}

async function balance(tenantId: string, code: string, upTo: string, locationId?: string): Promise<bigint> {
  return h.db.withTenant(tenantId, async (tx) => {
    const r = await tx.query<{ net: string }>(
      `select coalesce(sum(l.debit_minor - l.credit_minor), 0)::text as net
         from app.journal_line l
         join app.journal_entry e on e.tenant_id = l.tenant_id and e.id = l.journal_entry_id
         join app.gl_account a on a.tenant_id = l.tenant_id and a.id = l.account_id
        where e.status = 'posted' and a.code = $1 and e.document_date <= $2::date
          and ($3::uuid is null or l.location_id = $3)`,
      [code, upTo, locationId ?? null],
    );
    return BigInt(r.rows[0]!.net);
  });
}

async function buyableStockingUom(tenantId: string, productId: string): Promise<string> {
  return h.db.withTenant(tenantId, async (tx) => {
    const res = await tx.query<{ uom_id: string }>(
      `select pu.uom_id from app.product_uom pu
        join app.product p on p.tenant_id = pu.tenant_id and p.id = pu.product_id
       where pu.product_id = $1 and pu.uom_id = p.stocking_uom_id and pu.deleted_at is null and pu.can_buy`,
      [productId],
    );
    return res.rows[0]!.uom_id;
  });
}

async function supplierByRef(tenantId: string, ref: string): Promise<string> {
  return h.db.withTenant(tenantId, async (tx) =>
    (await tx.query<{ id: string }>(
      `select id from app.supplier where origin_ref = $1 and deleted_at is null`, [`supplier:${ref}`])).rows[0]!.id);
}

function receipt(caller: { supplierId: string; locationId: string; productId: string; uomId: string }, over: Record<string, unknown> = {}) {
  return {
    idempotencyKey: uuidv7(),
    supplierId: caller.supplierId,
    locationId: caller.locationId,
    businessDate: DAY,
    supplierInvoiceRef: `INV-${uuidv7().slice(-6)}`,
    lines: [{ lineNo: 1, productId: caller.productId, uomId: caller.uomId, qtyReceived: '10', qtyStock: '10', unitCostE4: '250000000' }],
    ...over,
  } as Parameters<Caller['receiving']['recordReceipt']>[0];
}

const receiptA = (over: Record<string, unknown> = {}) =>
  receipt({ supplierId: supplierA, locationId: outletA, productId: productA, uomId: uomA }, over);
const receiptB = (over: Record<string, unknown> = {}) =>
  receipt({ supplierId: supplierB, locationId: outletB, productId: productB, uomId: uomB }, over);

/** Write the rows a test fixture needs a write_log entry for. */
async function withWrite<T>(tenantId: string, fn: (tx: { query: (sql: string, p?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }, writeId: string) => Promise<T>): Promise<T> {
  return h.db.withTenant(tenantId, async (tx) => {
    const writeId = uuidv7();
    await tx.query(
      `insert into app.write_log (tenant_id, id, origin, hlc, op, schema_version, request_hash)
       values ($1,$2,'SERVER',$3,'test.fixture',1,decode('00','hex'))`,
      [tenantId, writeId, h.deps.clock.next()],
    );
    return fn(tx as never, writeId);
  });
}

/** An opening count: `qty` stocking units at `costE4` each, at a location. */
async function openingStock(tenantId: string, locationId: string, productId: string, qty: bigint, costE4: bigint): Promise<void> {
  await withWrite(tenantId, async (tx, writeId) => {
    const p = (await tx.query(
      `select p.stocking_uom_id as uom, u.qty_scale as scale from app.product p
         join app.unit_of_measure u on u.tenant_id = p.tenant_id and u.id = p.stocking_uom_id where p.id = $1`,
      [productId])).rows[0] as { uom: string; scale: number };
    const reason = (await tx.query(`select id from app.movement_reason where deleted_at is null order by code limit 1`)).rows[0] as { id: string };
    await tx.query(
      `insert into app.stock_movement
         (tenant_id, id, write_id, hlc, location_id, product_id, qty_delta, qty_scale, uom_id, reason_id,
          source_kind, unit_cost_e4, occurred_at, business_date)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'OPENING',$11,now(),'2026-08-01')`,
      [tenantId, uuidv7(), writeId, h.deps.clock.next(), locationId, productId, qty.toString(), p.scale, p.uom, reason.id, costE4.toString()],
    );
  });
}

async function cashAccount(tenantId: string, locationId: string, openingMinor: bigint): Promise<string> {
  const bank = await accountId(tenantId, '1200');
  return h.db.withTenant(tenantId, async (tx) => {
    const id = uuidv7();
    await tx.query(
      `insert into app.cash_account (tenant_id, id, account_id, kind, location_id, opening_balance_minor, opening_as_of)
       values ($1,$2,$3,'BANK',$4,$5,'2026-08-01')`,
      [tenantId, id, bank, locationId, openingMinor.toString()],
    );
    return id;
  });
}

/** A returned, then posted, pay period: the bureau's figures, never computed (§2.4). */
async function postedPayPeriod(tenantId: string, locationId: string, code: string): Promise<string> {
  const periodId = uuidv7();
  await withWrite(tenantId, async (tx, writeId) => {
    const employeeId = uuidv7();
    await tx.query(
      `insert into app.employee (tenant_id, id, write_id, hlc, staff_ref, display_name, location_id, started_on)
       values ($1,$2,$3,$4,$5,$5,$6,'2026-08-01')`,
      [tenantId, employeeId, writeId, h.deps.clock.next(), `EMP-${code}`, locationId],
    );
    await tx.query(
      `insert into app.pay_period (tenant_id, id, code, starts_on, ends_on) values ($1,$2,$3,'2026-08-01','2026-08-31')`,
      [tenantId, periodId, code]);
    await tx.query(
      `insert into app.payroll_entry
         (tenant_id, pay_period_id, employee_id, location_id, hours_worked_scaled,
          base_pay_minor, overtime_minor, commission_minor, allowances_minor, gross_pay_minor)
       values ($1,$2,$3,$4,16000,150000,20000,0,10000,180000)`,
      [tenantId, periodId, employeeId, locationId]);
    const importId = uuidv7();
    await tx.query(
      `insert into app.payroll_bureau_import
         (tenant_id, id, pay_period_id, bureau_ref, file_name, file_digest, imported_by,
          stated_gross_minor, stated_employee_tax_minor, stated_employee_social_minor,
          stated_other_minor, stated_employer_social_minor, stated_net_minor)
       values ($1,$2,$3,'B','f.csv','d',$4,180000,18000,9000,0,22500,153000)`,
      [tenantId, importId, periodId, uuidv7()]);
    await tx.query(
      `update app.payroll_entry set bureau_import_id = $2, bureau_employee_tax_minor = 18000,
              bureau_employee_social_minor = 9000, bureau_other_deductions_minor = 0,
              bureau_employer_social_minor = 22500, bureau_net_pay_minor = 153000
        where pay_period_id = $1`, [periodId, importId]);
    await tx.query(`update app.pay_period set status = 'exported', exported_at = transaction_timestamp() where id = $1`, [periodId]);
    await tx.query(`update app.pay_period set status = 'returned', returned_at = transaction_timestamp() where id = $1`, [periodId]);
  });
  const r = await sweepPayroll(h.db, { tenantId, postedBy: uuidv7(), postingRuleVersion: 1 });
  expect(r.exceptions).toBe(0);
  return periodId;
}

async function sale(caller: Caller, locationId: string, productId: string, tender: 'CASH' | 'CREDIT', customerId?: string, qty = '2'): Promise<string> {
  saleSeq += 1;
  const s = await caller.sales.createSale(await h.legacySale({
    idempotencyKey: uuidv7(), locationId, priceListCode: 'WHOLESALE',
    receiptNo: `BB-${String(saleSeq).padStart(5, '0')}`, businessDate: DAY,
    tender, ...(customerId === undefined ? {} : { customerId }),
    lines: [{ productId, qty }],
  }));
  return (s as { saleId: string }).saleId;
}

const RATES = { bandDays: [30, 60, 90], ratesBp: [100, 500, 2000, 5000, 10000] };

async function confirmPolicy(caller: Caller, confirmer: Caller): Promise<void> {
  const p = await caller.books.proposePolicy({
    idempotencyKey: uuidv7(), costingMethod: 'WEIGHTED_AVERAGE', landedCostAllocation: 'BY_VALUE', creditLoss: RATES,
  });
  await confirmer.books.confirmPolicy({ idempotencyKey: uuidv7(), policyId: (p as { policyId: string }).policyId });
}

// ---------------------------------------------------------------------------

beforeAll(async () => {
  h = await createApiHarness();
  tenantA = await h.provisionTenant('books-ga');
  tenantB = await h.provisionTenant('books-gb');
  await h.applyTemplate(tenantA, true);
  await h.applyTemplate(tenantB, true);
  for (const t of [tenantA, tenantB]) {
    const seeded = await h.db.withTenant(t, (tx) => seedDevLedger(tx, t));
    expect(seeded.unmappedRequired).toEqual([]);
  }
  rootA = await h.locationByCode(tenantA, 'ROOT');
  rootB = await h.locationByCode(tenantB, 'ROOT');
  outletA = await h.locationByCode(tenantA, 'OUT-01');
  outletB = (await h.firstOutlet(tenantB)).id;
  productA = (await h.pickProduct(tenantA)).id;
  uomA = await buyableStockingUom(tenantA, productA);
  productB = (await h.pickProduct(tenantB)).id;
  uomB = await buyableStockingUom(tenantB, productB);
  supplierA = await supplierByRef(tenantA, 'GHACEM');
  supplierB = await supplierByRef(tenantB, 'GHACEM');
  await h.seedWholesalePrice(tenantA, productA, 55_000_000n);
  await h.seedWholesalePrice(tenantB, productB, 55_000_000n);

  ownerA = h.callerFor(await h.identityFor(tenantA, { locs: [rootA, outletA] }));
  ownerB = h.callerFor(await h.identityFor(tenantB, { locs: [rootB, outletB] }));
  const ia = await h.principal(tenantA, { roleRef: 'accounts', scopeLocationId: rootA });
  accountsA = { identity: ia, caller: h.callerFor(ia) };
  const ib = await h.principal(tenantB, { roleRef: 'accounts', scopeLocationId: rootB });
  accountsB = { identity: ib, caller: h.callerFor(ib) };
  counterA = h.callerFor(await h.principal(tenantA, { roleRef: 'counter_staff', scopeLocationId: outletA }));

  const acc = await ownerA.credit.openAccount({
    idempotencyKey: uuidv7(),
    newCustomer: { code: 'BB-C1', name: 'Group B Contractor' },
    termsDays: 30, feeRateBpPerMonth: 200, creditLimitMinor: '99999999999',
  });
  creditCustomerA = acc.customerId;
}, 300_000);

afterAll(async () => {
  await h?.close();
});

// ---------------------------------------------------------------------------
// Policy — proposed by Accounts, in force only once CONFIRMED (§2.8)
// ---------------------------------------------------------------------------

describe('accounting policy', () => {
  it('counter staff can neither propose nor confirm', async () => {
    await expect(counterA.books.proposePolicy({
      idempotencyKey: uuidv7(), costingMethod: 'WEIGHTED_AVERAGE', landedCostAllocation: null, creditLoss: null,
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(counterA.books.confirmPolicy({ idempotencyKey: uuidv7(), policyId: uuidv7() }))
      .rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('a proposal is not in force: landed costs refuse until it is confirmed', async () => {
    const p = await accountsA.caller.books.proposePolicy({
      idempotencyKey: uuidv7(), costingMethod: null, landedCostAllocation: 'BY_VALUE', creditLoss: null,
    });
    const view = await accountsA.caller.books.policy();
    expect(view.policy).toMatchObject({ id: (p as { policyId: string }).policyId, confirmedAt: null });
    expect(view.landedCostsInForce).toBe(false);
    const r = await ownerA.receiving.recordReceipt(receiptA());
    await expect(accountsA.caller.books.recordLandedCost({
      idempotencyKey: uuidv7(), goodsReceiptId: r.goodsReceiptId, kind: 'DUTY', amountMinor: '100', incurredOn: DAY,
    })).rejects.toThrow(/LANDED_COST_POLICY_UNCONFIRMED/);
  });

  it('rates must be one per band', async () => {
    await expect(accountsA.caller.books.proposePolicy({
      idempotencyKey: uuidv7(), costingMethod: null, landedCostAllocation: null,
      creditLoss: { bandDays: [30, 60], ratesBp: [100, 200] },
    })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('confirming a version that has since been replaced is refused — confirm what you read', async () => {
    const first = await accountsA.caller.books.proposePolicy({
      idempotencyKey: uuidv7(), costingMethod: 'WEIGHTED_AVERAGE', landedCostAllocation: 'BY_VALUE', creditLoss: null,
    });
    await accountsA.caller.books.proposePolicy({
      idempotencyKey: uuidv7(), costingMethod: 'WEIGHTED_AVERAGE', landedCostAllocation: 'BY_VALUE', creditLoss: RATES,
    });
    await expect(accountsA.caller.books.confirmPolicy({
      idempotencyKey: uuidv7(), policyId: (first as { policyId: string }).policyId,
    })).rejects.toThrow(/POLICY_CHANGED/);
  });

  it('the history is append-only', async () => {
    await expect(h.db.withTenant(tenantA, (tx) => tx.query(`update app.books_policy set note = 'x'`))).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// The opening position
// ---------------------------------------------------------------------------

describe('the opening position', () => {
  let bankCash: string;

  it('derives stock from the opening count and the bank from its cash account', async () => {
    // 100 units at 2,000.0000 minor each → 200,000; the bank opens at 1,000,000.
    await openingStock(tenantA, outletA, productA, 100n * 10n ** BigInt(await scaleOf(tenantA, productA)), 20_000_000n);
    bankCash = await cashAccount(tenantA, rootA, 1_000_000n);
    const d = await accountsA.caller.books.openingDraft();
    expect(d.recorded).toBeNull();
    expect(d.uncostedStockLines).toBe(0);
    expect(d.stock.reduce((a, s) => a + BigInt(s.valueMinor), 0n)).toBe(200_000n);
    expect(d.cash).toEqual([expect.objectContaining({ locationId: rootA, balanceMinor: '1000000' })]);
    expect(d.derivedNetMinor).toBe('1200000');
    // Control accounts open from their own records, so they are not offered.
    expect(d.accounts.map((a) => a.code)).not.toContain('1300');
    expect(d.accounts.map((a) => a.code)).toContain('2500');
  });

  it('refuses a typed balance on a control account', async () => {
    await expect(accountsA.caller.books.recordOpeningBalance({
      idempotencyKey: uuidv7(), asAt: '2026-08-01', statedCapitalMinor: '0', retainedEarningsMinor: '0',
      typed: [{ accountId: await accountId(tenantA, '1300'), locationId: rootA, side: 'DEBIT', amountMinor: '1' }],
    })).rejects.toThrow(/CONTROL_ACCOUNT/);
  });

  it('REFUSES retained earnings that do not agree, naming the difference — never a plug', async () => {
    await expect(accountsA.caller.books.recordOpeningBalance({
      idempotencyKey: uuidv7(), asAt: '2026-08-01', statedCapitalMinor: '1000000', retainedEarningsMinor: '0',
      typed: [{ accountId: await accountId(tenantA, '2500'), locationId: rootA, side: 'CREDIT', amountMinor: '150000' }],
    })).rejects.toThrow(/OPENING_UNBALANCED.*difference of 50000/);
  });

  it('posts stock, bank, a loan, capital and retained earnings; the outlet clears to HQ', async () => {
    const r = await accountsA.caller.books.recordOpeningBalance({
      idempotencyKey: uuidv7(), asAt: '2026-08-01', statedCapitalMinor: '1000000', retainedEarningsMinor: '50000',
      typed: [{ accountId: await accountId(tenantA, '2500'), locationId: rootA, side: 'CREDIT', amountMinor: '150000', memo: 'bank loan' }],
    });
    expect(r.posting).toMatchObject({ status: 'posted' });
    const { net, at, total } = await linesFor(tenantA, 'opening_balance', (r as { openingId: string }).openingId);
    expect(total).toBe(0n);
    expect(net.get('1300')).toBe(200_000n);
    expect(net.get('1200')).toBe(1_000_000n);
    expect(net.get('2500')).toBe(-150_000n);
    expect(net.get('3000')).toBe(-1_000_000n);
    expect(net.get('3900')).toBe(-50_000n);
    expect(at('1900', outletA)).toBe(-200_000n);
    expect(at('1900', rootA)).toBe(200_000n);
  });

  it('is recorded once', async () => {
    await expect(accountsA.caller.books.recordOpeningBalance({
      idempotencyKey: uuidv7(), asAt: '2026-08-01', statedCapitalMinor: '0', retainedEarningsMinor: '1200000',
    })).rejects.toThrow(/OPENING_ALREADY_RECORDED/);
  });

  it('bank reconciliation does not count the opening balance twice', async () => {
    const v = await h.db.withTenant(tenantA, (tx) => monthlyView(tx, bankCash, '2026-08-31'));
    expect(v.ledgerBalanceMinor).toBe(1_000_000n);
    expect(v.depositsInTransitMinor).toBe(0n);
  });

  it('the balance sheet presents it under statement lines, and balances', async () => {
    const bs = await accountsA.caller.ledger.balanceSheetAsAt({ asAt: '2026-08-01' });
    expect(bs.balanced).toBe(true);
    const keys = bs.lines.map((l) => l.key);
    expect(keys).toEqual(expect.arrayContaining(['line:BS.CAP', 'line:BS.CASH', 'line:BS.INV', 'line:BS.LTB']));
    expect(bs.lines.find((l) => l.key === 'line:BS.CAP')?.amountMinor).toBe('1000000');
  });
});

async function scaleOf(tenantId: string, productId: string): Promise<number> {
  return h.db.withTenant(tenantId, async (tx) =>
    Number((await tx.query<{ s: number }>(
      `select u.qty_scale as s from app.product p join app.unit_of_measure u
         on u.tenant_id = p.tenant_id and u.id = p.stocking_uom_id where p.id = $1`, [productId])).rows[0]!.s));
}

// ---------------------------------------------------------------------------
// Supplier invoices and landed costs
// ---------------------------------------------------------------------------

describe('a supplier invoice clears its receipts into trade payables', () => {
  let receiptId: string;
  let grni: bigint;

  it('pre-fills the supplier and the receipts no invoice has billed', async () => {
    const r = await ownerA.receiving.recordReceipt(receiptA());
    receiptId = r.goodsReceiptId;
    await sweepGoodsReceipts(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    const list = await accountsA.caller.books.supplierInvoiceDraft({});
    expect(list.suppliers.map((s) => s.id)).toContain(supplierA);
    const d = await accountsA.caller.books.supplierInvoiceDraft({ supplierId: supplierA });
    const row = d.receipts.find((x) => x.id === receiptId)!;
    grni = BigInt(row.grniMinor);
    expect(grni).toBeGreaterThan(0n);
  });

  it('posts Dr GRNI / Cr AP, due on the supplier\'s terms', async () => {
    const r = await accountsA.caller.books.recordSupplierInvoice({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceRef: 'GH-1001', invoiceDate: '2026-08-22',
      totalMinor: grni.toString(), receiptIds: [receiptId], locationId: outletA,
    });
    expect(r.posting).toMatchObject({ status: 'posted' });
    const terms = await h.db.withTenant(tenantA, async (tx) =>
      Number((await tx.query<{ d: number }>(`select payment_terms_days as d from app.supplier where id = $1`, [supplierA])).rows[0]!.d));
    const due = new Date(Date.parse('2026-08-22T00:00:00Z') + terms * 86_400_000).toISOString().slice(0, 10);
    expect(r.dueDate).toBe(due);
    const { net } = await linesFor(tenantA, 'supplier_invoice', (r as { invoiceId: string }).invoiceId);
    expect(net.get('2150')).toBe(grni);
    expect(net.get('2100')).toBe(-grni);
  });

  it('a receipt is billed once, and an invoice number once per supplier', async () => {
    await expect(accountsA.caller.books.recordSupplierInvoice({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceRef: 'GH-1002', invoiceDate: '2026-08-22',
      totalMinor: '1', receiptIds: [receiptId], locationId: outletA,
    })).rejects.toThrow(/RECEIPT_ALREADY_INVOICED/);
    const other = await ownerA.receiving.recordReceipt(receiptA());
    await expect(accountsA.caller.books.recordSupplierInvoice({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceRef: 'gh-1001', invoiceDate: '2026-08-22',
      totalMinor: '1', receiptIds: [other.goodsReceiptId], locationId: outletA,
    })).rejects.toThrow(/INVOICE_DUPLICATE/);
  });

  it('when the receipt held no tax, the invoice claims it — and a price difference is variance', async () => {
    const r = await ownerA.receiving.recordReceipt(receiptA());
    await sweepGoodsReceipts(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    const d = await accountsA.caller.books.supplierInvoiceDraft({ supplierId: supplierA });
    const net = BigInt(d.receipts.find((x) => x.id === r.goodsReceiptId)!.grniMinor);
    const inv = await accountsA.caller.books.recordSupplierInvoice({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceRef: 'GH-1003', invoiceDate: '2026-08-23',
      totalMinor: (net + 15_000n + 700n).toString(), receiptIds: [r.goodsReceiptId], locationId: outletA,
      taxes: [{ taxCode: 'GH.VAT.STD', taxMinor: '15000' }],
    });
    expect(inv.posting).toMatchObject({ status: 'posted' });
    const { net: by } = await linesFor(tenantA, 'supplier_invoice', (inv as { invoiceId: string }).invoiceId);
    expect(by.get('1500')).toBe(15_000n);
    expect(by.get('5100')).toBe(700n);
    expect(by.get('2100')).toBe(-(net + 15_700n));
  });

  it('an invoice that omits its tax carries the receipt\'s — a claim is neither repeated nor reversed', async () => {
    const r = await ownerA.receiving.recordReceipt(receiptA({ taxes: [{ taxCode: 'GH.VAT.STD', taxMinor: '4000' }] }));
    await sweepGoodsReceipts(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    const d = await accountsA.caller.books.supplierInvoiceDraft({ supplierId: supplierA });
    const owed = BigInt(d.receipts.find((x) => x.id === r.goodsReceiptId)!.grniMinor);
    const inv = await accountsA.caller.books.recordSupplierInvoice({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceRef: 'GH-1004', invoiceDate: '2026-08-23',
      totalMinor: owed.toString(), receiptIds: [r.goodsReceiptId], locationId: outletA,
    });
    expect(inv.posting).toMatchObject({ status: 'posted' });
    const { net: by } = await linesFor(tenantA, 'supplier_invoice', (inv as { invoiceId: string }).invoiceId);
    expect(by.get('1500') ?? 0n).toBe(0n);
    expect(by.get('5100') ?? 0n).toBe(0n);
    expect(by.get('2100')).toBe(-owed);
    const copied = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query<{ tax_code: string; tax_minor: string }>(
        `select tax_code, tax_minor::text from app.supplier_invoice_tax where supplier_invoice_id = $1`,
        [(inv as { invoiceId: string }).invoiceId],
      )).rows);
    expect(copied).toEqual([{ tax_code: 'GH.VAT.STD', tax_minor: '4000' }]);
  });
});

describe('landed costs', () => {
  let receiptId: string;

  it('once the split is confirmed, duty lands on the receipt\'s stock and is accrued', async () => {
    await confirmPolicy(accountsA.caller, accountsA.caller);
    const view = await accountsA.caller.books.policy();
    expect(view.landedCostsInForce).toBe(true);
    expect(view.costingInForce).toBe(true);
    const r = await ownerA.receiving.recordReceipt(receiptA());
    receiptId = r.goodsReceiptId;
    const list = await accountsA.caller.books.landedCostDraft({});
    expect(list.receipts.map((x) => x.id)).toContain(receiptId);
    const d = await accountsA.caller.books.landedCostDraft({ goodsReceiptId: receiptId });
    expect(d.receipt?.lines).toHaveLength(1);

    const lc = await accountsA.caller.books.recordLandedCost({
      idempotencyKey: uuidv7(), goodsReceiptId: receiptId, kind: 'DUTY', amountMinor: '10001', incurredOn: DAY, reference: 'CUS-77',
    });
    expect(lc.posting).toMatchObject({ status: 'posted' });
    expect((lc as { allocations: { amountMinor: string }[] }).allocations.map((a) => a.amountMinor)).toEqual(['10001']);
    const { net } = await linesFor(tenantA, 'landed_cost', (lc as { landedCostId: string }).landedCostId);
    expect(net.get('1300')).toBe(10_001n);
    expect(net.get('2160')).toBe(-10_001n);
  });

  it('cannot be incurred before the goods arrived', async () => {
    await expect(accountsA.caller.books.recordLandedCost({
      idempotencyKey: uuidv7(), goodsReceiptId: receiptId, kind: 'FREIGHT', amountMinor: '5', incurredOn: '2026-08-19',
    })).rejects.toThrow(/INCURRED_BEFORE_RECEIPT/);
  });
});

// ---------------------------------------------------------------------------
// Cost of sales — the method confirmed above, so sales now relieve stock
// ---------------------------------------------------------------------------

describe('cost of sales, once the costing method is confirmed (Q16)', () => {
  it('a sale posts Dr COGS / Cr Inventory at the weighted average — landed costs included', async () => {
    const saleId = await sale(ownerA, outletA, productA, 'CASH');
    const expected = await h.db.withTenant(tenantA, (tx) => costOfMovements(tx, 'SALE', saleId, DAY));
    expect(expected).toBeGreaterThan(0n);
    const r = await sweepSettledSales(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    expect(r.outcomes.find((o) => o.saleId === saleId)?.result.status).toBe('posted');
    const { net } = await linesFor(tenantA, 'cash_sale', saleId);
    expect(net.get('5000')).toBe(expected);
    expect(net.get('1300')).toBe(-expected);

    // The duty is in the basis: without it the same sale would cost less.
    const withoutLanded = await h.db.withTenant(tenantA, (tx) => costOfMovements(tx, 'SALE', saleId, '2026-08-19'));
    expect(withoutLanded).toBeLessThan(expected);
  });
});

// ---------------------------------------------------------------------------
// Payroll payments — what the bureau said was owed, never typed
// ---------------------------------------------------------------------------

describe('paying payroll', () => {
  let periodId: string;

  it('pre-fills each liability from the posted period', async () => {
    periodId = await postedPayPeriod(tenantA, outletA, 'GB-2026-08');
    const v = await accountsA.caller.books.payrollOwed({ payPeriodId: periodId });
    const p = v.periods[0]!;
    expect(p.status).toBe('posted');
    expect(Object.fromEntries(p.liabilities.map((l) => [l.liability, l.owedMinor]))).toEqual({
      NET_PAY: '153000', EMPLOYEE_TAX: '18000', SOCIAL_SECURITY: '31500', OTHER_DEDUCTIONS: '0',
    });
  });

  it('net pay paid from the bank at HQ clears the outlet\'s payable, and the period is paid', async () => {
    const r = await accountsA.caller.books.recordPayrollPayment({
      idempotencyKey: uuidv7(), payPeriodId: periodId, liability: 'NET_PAY', paidOn: '2026-08-31',
      paidFrom: 'BANK', reference: 'BULK-0831', locationId: rootA,
    });
    expect(r.amountMinor).toBe('153000');
    expect(r.posting).toMatchObject({ status: 'posted' });
    const { at, total } = await linesFor(tenantA, 'payroll_payment', (r as { paymentId: string }).paymentId);
    expect(total).toBe(0n);
    expect(at('2350', outletA)).toBe(153_000n);
    expect(at('1200', rootA)).toBe(-153_000n);
    expect(await balance(tenantA, '2350', '2026-08-31', outletA)).toBe(0n);
    const status = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query<{ status: string }>(`select status from app.pay_period where id = $1`, [periodId])).rows[0]!.status);
    expect(status).toBe('paid');
  });

  it('social security clears both payables in one remittance', async () => {
    const r = await accountsA.caller.books.recordPayrollPayment({
      idempotencyKey: uuidv7(), payPeriodId: periodId, liability: 'SOCIAL_SECURITY', paidOn: '2026-09-14',
      paidFrom: 'BANK', reference: 'SS-CONTRIB-09', locationId: rootA,
    });
    expect(r.amountMinor).toBe('31500');
    expect(await balance(tenantA, '2320', '2026-09-30')).toBe(0n);
    expect(await balance(tenantA, '2330', '2026-09-30')).toBe(0n);
  });

  it('refuses paying twice, and paying what is not owed', async () => {
    await expect(accountsA.caller.books.recordPayrollPayment({
      idempotencyKey: uuidv7(), payPeriodId: periodId, liability: 'NET_PAY', paidOn: '2026-08-31',
      paidFrom: 'BANK', reference: 'AGAIN', locationId: rootA,
    })).rejects.toThrow(/ALREADY_PAID/);
    await expect(accountsA.caller.books.recordPayrollPayment({
      idempotencyKey: uuidv7(), payPeriodId: periodId, liability: 'OTHER_DEDUCTIONS', paidOn: '2026-08-31',
      paidFrom: 'BANK', reference: 'NONE', locationId: rootA,
    })).rejects.toThrow(/NOTHING_OWED/);
  });
});

// ---------------------------------------------------------------------------
// Tax settlement — the ledger proposes, the person pays
// ---------------------------------------------------------------------------

describe('settling sales tax', () => {
  it('proposes output less input per location, and refuses a figure the ledger no longer agrees with', async () => {
    const taxed = await ownerA.receiving.recordReceipt(receiptA({ taxes: [{ taxCode: 'GH.VAT.STD', taxMinor: '4000' }] }));
    expect(taxed.taxes).toHaveLength(1);
    await sweepGoodsReceipts(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    // Enough sales that output tax exceeds every input tax claimed above.
    await sale(ownerA, outletA, productA, 'CASH', undefined, '40');
    await sweepSettledSales(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });

    const p = await accountsA.caller.books.taxProposal({ throughDate: '2026-08-31' });
    const output = -(await balance(tenantA, '2200', '2026-08-31'));
    const input = await balance(tenantA, '1500', '2026-08-31');
    expect(BigInt(p.outputMinor)).toBe(output);
    expect(BigInt(p.inputMinor)).toBe(input);
    expect(BigInt(p.netMinor)).toBe(output - input);
    expect(BigInt(p.netMinor)).toBeGreaterThan(0n);

    await expect(accountsA.caller.books.recordTaxSettlement({
      idempotencyKey: uuidv7(), throughDate: '2026-08-31', expectedNetMinor: (BigInt(p.netMinor) + 1n).toString(),
      paidOn: '2026-09-15', paidFrom: 'BANK', reference: 'GRA-08', locationId: rootA,
    })).rejects.toThrow(/LEDGER_MOVED/);
  });

  it('clears both tax accounts to zero; a filed amount that differs is booked openly', async () => {
    const p = await accountsA.caller.books.taxProposal({ throughDate: '2026-08-31' });
    const filed = BigInt(p.netMinor) + 300n;
    const r = await accountsA.caller.books.recordTaxSettlement({
      idempotencyKey: uuidv7(), throughDate: '2026-08-31', expectedNetMinor: p.netMinor, filedMinor: filed.toString(),
      paidOn: '2026-09-15', paidFrom: 'BANK', reference: 'GRA-08', locationId: rootA,
    });
    expect(r.posting).toMatchObject({ status: 'posted' });
    expect(r.differenceMinor).toBe('300');
    const { net, total } = await linesFor(tenantA, 'tax_settlement', (r as { settlementId: string }).settlementId);
    expect(total).toBe(0n);
    expect(net.get('6910')).toBe(300n);
    expect(net.get('1200')).toBe(-filed);
    for (const loc of [rootA, outletA]) {
      expect(await balance(tenantA, '2200', '2026-09-30', loc)).toBe(0n);
      expect(await balance(tenantA, '1500', '2026-09-30', loc)).toBe(0n);
    }
    const after = await accountsA.caller.books.taxProposal({ throughDate: '2026-09-30' });
    expect(after.netMinor).toBe('0');
    expect(after.lastThroughDate).toBe('2026-08-31');
  });

  it('a range is settled once', async () => {
    await expect(accountsA.caller.books.recordTaxSettlement({
      idempotencyKey: uuidv7(), throughDate: '2026-08-31', expectedNetMinor: '0',
      paidOn: '2026-09-15', paidFrom: 'BANK', reference: 'X', locationId: rootA,
    })).rejects.toThrow(/SETTLEMENT_NOT_LATER/);
  });
});

// ---------------------------------------------------------------------------
// The credit-loss allowance
// ---------------------------------------------------------------------------

describe('the credit-loss allowance', () => {
  it('ages every customer and applies the confirmed rates', async () => {
    await sale(ownerA, outletA, productA, 'CREDIT', creditCustomerA);
    // Due 30 days after 20 Aug → 19 Sep; on 15 Nov that is 57 days past due.
    const v = await accountsA.caller.books.allowancePreview({ asAt: '2026-11-15' });
    expect(v.inForce).toBe(true);
    const band = v.bands.find((b) => b.label === '31-60')!;
    expect(BigInt(band.outstandingMinor)).toBeGreaterThan(0n);
    const expected = v.bands.reduce((a, b) => a + (BigInt(b.outstandingMinor) * BigInt(b.rateBp) + 5000n) / 10000n, 0n);
    expect(v.requiredMinor).toBe(expected.toString());

    await expect(accountsA.caller.books.runAllowance({
      idempotencyKey: uuidv7(), asAt: '2026-11-15', expectedRequiredMinor: (expected + 1n).toString(),
    })).rejects.toThrow(/LEDGER_MOVED/);

    const r = await accountsA.caller.books.runAllowance({
      idempotencyKey: uuidv7(), asAt: '2026-11-15', expectedRequiredMinor: expected.toString(),
    });
    expect(r.posting).toMatchObject({ status: 'posted' });
    const { at } = await linesFor(tenantA, 'credit_loss_allowance', (r as { runId: string }).runId);
    expect(at('6150', rootA)).toBe(expected);
    expect(at('1410', rootA)).toBe(-expected);
  });

  it('only the movement posts next time, and a run is never backdated', async () => {
    await expect(accountsA.caller.books.runAllowance({
      idempotencyKey: uuidv7(), asAt: '2026-11-15', expectedRequiredMinor: '0',
    })).rejects.toThrow(/ALLOWANCE_NOT_LATER/);
    const v = await accountsA.caller.books.allowancePreview({ asAt: '2026-12-31' });
    const r = await accountsA.caller.books.runAllowance({
      idempotencyKey: uuidv7(), asAt: '2026-12-31', expectedRequiredMinor: v.requiredMinor!,
    });
    expect(r.deltaMinor).toBe((BigInt(v.requiredMinor!) - BigInt(v.currentMinor)).toString());
    expect(-(await balance(tenantA, '1410', '2026-12-31'))).toBe(BigInt(v.requiredMinor!));
  });
});

// ---------------------------------------------------------------------------
// The chart — approved against a fingerprint, visibly stale after a change
// ---------------------------------------------------------------------------

describe('chart approval (§2.8)', () => {
  it('is the accountant\'s act, against the chart they reviewed, and goes stale when the chart changes', async () => {
    const c = await accountsA.caller.books.chart();
    expect(c.status).toBe('none');
    expect(c.accounts.find((a) => a.code === '3000')?.reportLineKey).toBe('BS.CAP');
    await expect(counterA.books.approveChart({
      idempotencyKey: uuidv7(), fingerprint: c.fingerprint, approverName: 'X', qualification: 'Y',
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(accountsA.caller.books.approveChart({
      idempotencyKey: uuidv7(), fingerprint: '0'.repeat(64), approverName: 'A. Mensah', qualification: 'ICAG',
    })).rejects.toThrow(/CHART_CHANGED/);
    await accountsA.caller.books.approveChart({
      idempotencyKey: uuidv7(), fingerprint: c.fingerprint, approverName: 'A. Mensah', qualification: 'ICAG member',
    });
    expect((await accountsA.caller.books.chart()).status).toBe('approved');

    await h.db.withTenant(tenantA, (tx) => tx.query(
      `insert into app.gl_account (tenant_id, id, code, name, account_type, normal_balance, is_postable, report_line_key)
       values ($1,$2,'1610','Vehicles','ASSET','D',true,'BS.PPE')`, [tenantA, uuidv7()]));
    const after = await accountsA.caller.books.chart();
    expect(after.status).toBe('stale');
    expect(after.approval?.approverName).toBe('A. Mensah');
  });
});

// ---------------------------------------------------------------------------
// Isolation — every query, two tenants (CLAUDE.md §2.7 category 3)
// ---------------------------------------------------------------------------

describe('two tenants', () => {
  let bReceipt: string;
  let bPeriod: string;

  beforeAll(async () => {
    // Tenant B holds one of everything these reads return.
    await confirmPolicy(accountsB.caller, accountsB.caller);
    const r = await ownerB.receiving.recordReceipt(receiptB({ taxes: [{ taxCode: 'GH.VAT.STD', taxMinor: '9000' }] }));
    bReceipt = r.goodsReceiptId;
    await sweepGoodsReceipts(h.db, { tenantId: tenantB, postedBy: accountsB.identity.userId, postingRuleVersion: 1 });
    bPeriod = await postedPayPeriod(tenantB, outletB, 'GB-B-2026-08');
    await openingStock(tenantB, outletB, productB, 5n * 10n ** BigInt(await scaleOf(tenantB, productB)), 10_000_000n);
    await cashAccount(tenantB, rootB, 777_000n);
    const accB = await ownerB.credit.openAccount({
      idempotencyKey: uuidv7(), newCustomer: { code: 'BB-B1', name: 'B Contractor' },
      termsDays: 30, feeRateBpPerMonth: 200, creditLimitMinor: '99999999999',
    });
    await sale(ownerB, outletB, productB, 'CREDIT', accB.customerId);
  }, 300_000);

  async function bLocations(): Promise<Set<string>> {
    return h.db.asAdmin(async (tx) => new Set(
      (await tx.query<{ id: string }>(`select id from app.location where tenant_id = $1`, [tenantB])).rows.map((x) => x.id)));
  }

  it('[isolation:books.policy] each tenant sees its own policy', async () => {
    const bRows = await h.db.asAdmin(async (tx) =>
      (await tx.query<{ id: string }>(`select id from app.books_policy where tenant_id = $1`, [tenantB])).rows.map((x) => x.id));
    expect(bRows.length).toBeGreaterThan(0);
    const a = await accountsA.caller.books.policy();
    expect(a.policy).not.toBeNull();
    expect(bRows).not.toContain((a.policy as { id: string }).id);
    const b = await accountsB.caller.books.policy();
    expect(bRows).toContain((b.policy as { id: string }).id);
  });

  it('[isolation:books.payrollOwed] B\'s pay periods are invisible, and naming one answers as a nonexistent one', async () => {
    const a = await accountsA.caller.books.payrollOwed({});
    expect(a.periods.length).toBeGreaterThan(0);
    expect(a.periods.map((p) => p.id)).not.toContain(bPeriod);
    expect((await accountsB.caller.books.payrollOwed({})).periods.map((p) => p.id)).toContain(bPeriod);
    expect(await accountsA.caller.books.payrollOwed({ payPeriodId: bPeriod }))
      .toEqual(await accountsA.caller.books.payrollOwed({ payPeriodId: uuidv7() }));
  });

  it('[isolation:books.taxProposal] A\'s proposal is A\'s ledger alone', async () => {
    const locs = await bLocations();
    const b = await accountsB.caller.books.taxProposal({ throughDate: '2026-12-31' });
    expect(b.parts.length).toBeGreaterThan(0);
    const a = await accountsA.caller.books.taxProposal({ throughDate: '2026-12-31' });
    expect(a.parts.some((p) => locs.has(p.locationId))).toBe(false);
    expect(BigInt(a.inputMinor)).toBe(await balance(tenantA, '1500', '2026-12-31'));
  });

  it('[isolation:books.allowancePreview] A\'s ageing holds none of B\'s customers', async () => {
    const b = await accountsB.caller.books.allowancePreview({ asAt: '2026-11-15' });
    expect(b.bands.reduce((s, x) => s + BigInt(x.outstandingMinor), 0n)).toBeGreaterThan(0n);
    const a = await accountsA.caller.books.allowancePreview({ asAt: '2026-11-15' });
    const aOutstanding = await h.db.asAdmin(async (tx) => BigInt((await tx.query<{ n: string }>(
      `select coalesce(sum(c.amount_minor + coalesce((select sum(x.amount_minor) from app.credit_entry x
                where x.tenant_id = c.tenant_id and x.applies_to_id = c.id and x.kind <> 'FEE'
                  and x.business_date <= '2026-11-15'), 0)), 0)::text as n
         from app.credit_entry c where c.tenant_id = $1 and c.kind = 'CHARGE' and c.business_date <= '2026-11-15'`,
      [tenantA])).rows[0]!.n));
    expect(a.bands.reduce((s, x) => s + BigInt(x.outstandingMinor), 0n)).toBe(aOutstanding);
  });

  it('[isolation:books.supplierInvoiceDraft] B\'s suppliers and receipts are invisible', async () => {
    const b = await accountsB.caller.books.supplierInvoiceDraft({});
    expect(b.suppliers.map((s) => s.id)).toContain(supplierB);
    const a = await accountsA.caller.books.supplierInvoiceDraft({});
    expect(a.suppliers.map((s) => s.id)).not.toContain(supplierB);
    const named = await accountsA.caller.books.supplierInvoiceDraft({ supplierId: supplierB }).catch((e: { code: string; message: string }) => [e.code, e.message]);
    const none = await accountsA.caller.books.supplierInvoiceDraft({ supplierId: uuidv7() }).catch((e: { code: string; message: string }) => [e.code, e.message]);
    expect(named).toEqual(none);
  });

  it('[isolation:books.landedCostDraft] B\'s receipts are invisible', async () => {
    expect((await accountsB.caller.books.landedCostDraft({})).receipts.map((r) => r.id)).toContain(bReceipt);
    const a = await accountsA.caller.books.landedCostDraft({});
    expect(a.receipts.length).toBeGreaterThan(0);
    expect(a.receipts.map((r) => r.id)).not.toContain(bReceipt);
    const named = await accountsA.caller.books.landedCostDraft({ goodsReceiptId: bReceipt }).catch((e: { code: string; message: string }) => [e.code, e.message]);
    const none = await accountsA.caller.books.landedCostDraft({ goodsReceiptId: uuidv7() }).catch((e: { code: string; message: string }) => [e.code, e.message]);
    expect(named).toEqual(none);
  });

  it('[isolation:books.openingDraft] A\'s derived stock and cash are A\'s alone', async () => {
    const locs = await bLocations();
    const b = await accountsB.caller.books.openingDraft();
    expect(b.cash.map((c) => c.balanceMinor)).toContain('777000');
    const a = await accountsA.caller.books.openingDraft();
    expect(a.stock.length).toBeGreaterThan(0);
    expect([...a.stock, ...a.cash].some((x) => locs.has(x.locationId))).toBe(false);
    expect(a.cash.map((c) => c.balanceMinor)).not.toContain('777000');
  });

  it('[isolation:books.chart] A\'s chart lists A\'s accounts only', async () => {
    const bIds = await h.db.asAdmin(async (tx) =>
      (await tx.query<{ id: string }>(`select id from app.gl_account where tenant_id = $1`, [tenantB])).rows.map((x) => x.id));
    expect(bIds.length).toBeGreaterThan(0);
    const a = await accountsA.caller.books.chart();
    expect(a.accounts.length).toBeGreaterThan(0);
    expect(a.accounts.some((x) => bIds.includes(x.id))).toBe(false);
    expect(a.status).toBe('stale');
    expect((await accountsB.caller.books.chart()).status).toBe('none');
  });

  it('a write naming B\'s receipt is refused as unknown', async () => {
    await expect(accountsA.caller.books.recordLandedCost({
      idempotencyKey: uuidv7(), goodsReceiptId: bReceipt, kind: 'DUTY', amountMinor: '1', incurredOn: DAY,
    })).rejects.toThrow(/UNKNOWN_RECEIPT/);
    await expect(accountsA.caller.books.recordSupplierInvoice({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceRef: 'X-B', invoiceDate: DAY,
      totalMinor: '1', receiptIds: [bReceipt], locationId: outletA,
    })).rejects.toThrow(/UNKNOWN_RECEIPT/);
  });
});
