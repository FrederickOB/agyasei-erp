/**
 * BOOKS, GROUP A LEFTOVERS (0043), through the real routes and sweeps,
 * asserted account by account against the DRAFT dev chart (seedDevLedger):
 *
 *   1300 Inventory · 1350 Inventory in transit · 1400 Trade receivables
 *   1900 Inter-location clearing · 2100 Trade payables · 3000 Capital
 *   3900 Retained earnings · 5200 Stock adjustments
 *
 *   · Opening balances per customer and per supplier: the receivables and
 *     payables controls open with names behind them, and the same figures
 *     open the credit ledger and the supplier's unpaid bills.
 *   · Stock adjustments and transfers post at the weighted average — but
 *     only once the costing method is confirmed (Q16).
 *
 * Money-touching (CLAUDE.md §2.7 category 1) and read paths (category 3):
 * the two-tenant isolation tests are at the bottom.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ageingBands,
  costOfMovementIds,
  seedDevLedger,
  sweepStockAdjustments,
  sweepStockTransfers,
  sweepSupplierInvoices,
  transferInValues,
  uuidv7,
  type TransferInValue,
} from '@erp/db';
import { costBasisByLocation, loadCostBasis, withTransferIns, type CostBasisRow } from '../src/cost-basis.js';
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
let productB: string;
let supplierA: string;
let supplierB: string;
let customerA: string;
let creditAccountA: string;
let customerB: string;

let ownerA: Caller;
let ownerB: Caller;
let accountsA: { identity: VerifiedIdentity; caller: Caller };
let accountsB: { identity: VerifiedIdentity; caller: Caller };

const AS_AT = '2026-08-01';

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
    return { net, at, total: r.rows.reduce((a, x) => a + BigInt(x.net), 0n), rows: r.rows.length };
  });
}

/** Net debit on an account across every posted entry, at one location or all. */
async function balanceOf(tenantId: string, code: string, locationId?: string): Promise<bigint> {
  return h.db.withTenant(tenantId, async (tx) => BigInt((await tx.query<{ net: string }>(
    `select coalesce(sum(l.debit_minor) - sum(l.credit_minor), 0)::text as net
       from app.journal_line l
       join app.journal_entry e on e.tenant_id = l.tenant_id and e.id = l.journal_entry_id and e.status = 'posted'
       join app.gl_account a on a.tenant_id = l.tenant_id and a.id = l.account_id
      where a.code = $1 and ($2::uuid is null or l.location_id = $2::uuid)`,
    [code, locationId ?? null])).rows[0]!.net));
}

async function supplierByRef(tenantId: string, ref: string): Promise<string> {
  return h.db.withTenant(tenantId, async (tx) =>
    (await tx.query<{ id: string }>(
      `select id from app.supplier where origin_ref = $1 and deleted_at is null`, [`supplier:${ref}`])).rows[0]!.id);
}

async function scaleOf(tenantId: string, productId: string): Promise<number> {
  return h.db.withTenant(tenantId, async (tx) =>
    Number((await tx.query<{ s: number }>(
      `select u.qty_scale as s from app.product p join app.unit_of_measure u
         on u.tenant_id = p.tenant_id and u.id = p.stocking_uom_id where p.id = $1`, [productId])).rows[0]!.s));
}

/** Another stocked product, never bought or counted. */
async function anotherProduct(tenantId: string, notThese: readonly string[]): Promise<string> {
  return h.db.withTenant(tenantId, async (tx) =>
    (await tx.query<{ id: string }>(
      `select id from app.product where id <> all($1::uuid[]) and stock_tracking = 'STOCKED' and deleted_at is null
        order by sku_code limit 1`,
      [notThese])).rows[0]!.id);
}

/** Records a movement through the real route; returns its id. Quantities are whole units. */
async function move(
  owner: Caller, tenantId: string, locationId: string, productId: string, units: bigint,
  sourceKind: 'OPENING' | 'COUNT_ADJUST' | 'WRITE_OFF' | 'CORRECTION' | 'TRANSFER_OUT' | 'TRANSFER_IN',
  businessDate: string, unitCostE4?: bigint,
): Promise<string> {
  const key = uuidv7();
  const scale = await scaleOf(tenantId, productId);
  await owner.inventory.recordMovement({
    idempotencyKey: key, locationId, productId, qtyDelta: (units * 10n ** BigInt(scale)).toString(),
    sourceKind, reasonCode: 'DAMAGE', businessDate,
    ...(unitCostE4 === undefined ? {} : { unitCostE4: unitCostE4.toString() }),
  });
  return h.db.withTenant(tenantId, async (tx) =>
    (await tx.query<{ id: string }>(`select id from app.stock_movement where write_id = $1`, [key])).rows[0]!.id);
}

async function confirmPolicy(caller: Caller): Promise<void> {
  const p = await caller.books.proposePolicy({
    idempotencyKey: uuidv7(), costingMethod: 'WEIGHTED_AVERAGE', landedCostAllocation: null, creditLoss: null,
  });
  await caller.books.confirmPolicy({ idempotencyKey: uuidv7(), policyId: (p as { policyId: string }).policyId });
}

const sweepOpts = (tenantId: string, postedBy: string) => ({ tenantId, postedBy, postingRuleVersion: 1 });

// ---------------------------------------------------------------------------

beforeAll(async () => {
  h = await createApiHarness();
  tenantA = await h.provisionTenant('books-gla');
  tenantB = await h.provisionTenant('books-glb');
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
  productB = (await h.pickProduct(tenantB)).id;
  supplierA = await supplierByRef(tenantA, 'GHACEM');
  supplierB = await supplierByRef(tenantB, 'GHACEM');

  ownerA = h.callerFor(await h.identityFor(tenantA, { locs: [rootA, outletA] }));
  ownerB = h.callerFor(await h.identityFor(tenantB, { locs: [rootB, outletB] }));
  const ia = await h.principal(tenantA, { roleRef: 'accounts', scopeLocationId: rootA });
  accountsA = { identity: ia, caller: h.callerFor(ia) };
  const ib = await h.principal(tenantB, { roleRef: 'accounts', scopeLocationId: rootB });
  accountsB = { identity: ib, caller: h.callerFor(ib) };

  const acc = await ownerA.credit.openAccount({
    idempotencyKey: uuidv7(), newCustomer: { code: 'GL-C1', name: 'Carried-over Contractor' },
    termsDays: 30, feeRateBpPerMonth: 200, creditLimitMinor: '99999999999',
  });
  customerA = acc.customerId;
  creditAccountA = acc.accountId;
  const accB = await ownerB.credit.openAccount({
    idempotencyKey: uuidv7(), newCustomer: { code: 'GL-B1', name: 'B Contractor' },
    termsDays: 30, feeRateBpPerMonth: 200, creditLimitMinor: '99999999999',
  });
  customerB = accB.customerId;
}, 300_000);

afterAll(async () => {
  await h?.close();
});

// ---------------------------------------------------------------------------
// Opening balances per customer and per supplier
// ---------------------------------------------------------------------------

describe('opening balances per customer and per supplier', () => {
  let openingId: string;

  const opening = (over: Partial<Parameters<Caller['books']['recordOpeningBalance']>[0]> = {}) => ({
    idempotencyKey: uuidv7(), asAt: AS_AT, statedCapitalMinor: '150000', retainedEarningsMinor: '50000',
    receivables: [
      // Already two months overdue on the day the books open.
      { customerId: customerA, locationId: outletA, amountMinor: '200000', dueDate: '2026-06-01' },
      { customerId: customerA, locationId: outletA, amountMinor: '100000', dueDate: '2026-08-31' },
    ],
    payables: [{
      supplierId: supplierA, locationId: outletA, invoiceRef: 'OLD-0091', invoiceDate: '2026-07-20',
      dueDate: '2026-08-19', amountMinor: '100000',
    }],
    ...over,
  });

  it('the draft offers customers with a credit account, and suppliers', async () => {
    const d = await accountsA.caller.books.openingDraft();
    expect(d.customers.map((c) => c.id)).toContain(customerA);
    expect(d.suppliers.map((s) => s.id)).toContain(supplierA);
    // The receivables and payables controls are still never typed.
    expect(d.accounts.map((a) => a.code)).not.toContain('1400');
    expect(d.accounts.map((a) => a.code)).not.toContain('2100');
  });

  it('refuses a customer with no credit account', async () => {
    await expect(accountsA.caller.books.recordOpeningBalance(opening({
      receivables: [{ customerId: uuidv7(), locationId: outletA, amountMinor: '1', dueDate: AS_AT }],
    }))).rejects.toThrow(/NO_CREDIT_ACCOUNT/);
  });

  it('refuses the same supplier invoice twice', async () => {
    const p = opening().payables![0]!;
    await expect(accountsA.caller.books.recordOpeningBalance(opening({ payables: [p, { ...p }] })))
      .rejects.toThrow(/DUPLICATE_INVOICE_REF/);
  });

  it('refuses a supplier invoice dated after the books open', async () => {
    const p = opening().payables![0]!;
    await expect(accountsA.caller.books.recordOpeningBalance(opening({ payables: [{ ...p, invoiceDate: '2026-08-02', dueDate: '2026-09-01' }] })))
      .rejects.toThrow(/on or before the opening date/);
  });

  it('counts receivables and payables when it checks retained earnings — never a plug', async () => {
    // 300,000 owed in, 100,000 owed out, 150,000 capital: retained earnings must be 50,000.
    await expect(accountsA.caller.books.recordOpeningBalance(opening({ retainedEarningsMinor: '0' })))
      .rejects.toThrow(/OPENING_UNBALANCED.*difference of 50000/);
  });

  it('posts AR to each customer and AP to each supplier, where the debt sits', async () => {
    const r = await accountsA.caller.books.recordOpeningBalance(opening());
    expect(r.posting).toMatchObject({ status: 'posted' });
    openingId = (r as { openingId: string }).openingId;
    const { at, net, total } = await linesFor(tenantA, 'opening_balance', openingId);
    expect(total).toBe(0n);
    expect(at('1400', outletA)).toBe(300_000n);
    expect(at('2100', outletA)).toBe(-100_000n);
    expect(net.get('3000')).toBe(-150_000n);
    expect(net.get('3900')).toBe(-50_000n);
    // The outlet's net 200,000 clears to the head office, where equity sits.
    expect(at('1900', outletA)).toBe(-200_000n);
    expect(at('1900', rootA)).toBe(200_000n);

    const parties = await h.db.withTenant(tenantA, async (tx) => (await tx.query<{ code: string; kind: string; id: string }>(
      `select a.code, l.counterparty_kind as kind, l.counterparty_id as id
         from app.journal_line l
         join app.journal_entry e on e.tenant_id = l.tenant_id and e.id = l.journal_entry_id
         join app.gl_account a on a.tenant_id = l.tenant_id and a.id = l.account_id
        where e.source_id = $1 and a.code in ('1400','2100') order by a.code, l.debit_minor`, [openingId])).rows);
    expect(parties).toEqual([
      { code: '1400', kind: 'customer', id: customerA },
      { code: '1400', kind: 'customer', id: customerA },
      { code: '2100', kind: 'supplier', id: supplierA },
    ]);
  });

  it('opens the customer\'s credit ledger with the same figures, so exposure and ageing see them', async () => {
    const e = await ownerA.credit.exposure({ accountId: creditAccountA });
    expect(e).toMatchObject({ exposureMinor: '300000' });
    const charges = await h.db.withTenant(tenantA, async (tx) => (await tx.query<{ amount: string; due: string; date: string }>(
      `select amount_minor::text as amount, due_date::text as due, business_date::text as date
         from app.credit_entry where source_kind = 'OPENING' and source_id = $1 order by due_date`, [openingId])).rows);
    expect(charges).toEqual([
      { amount: '200000', due: '2026-06-01', date: AS_AT },
      { amount: '100000', due: '2026-08-31', date: AS_AT },
    ]);
    // On the opening day: 61 days past due → the 60+ band; the other not yet due.
    const bands = await h.db.withTenant(tenantA, (tx) => ageingBands(tx, AS_AT, [30, 60, 90]));
    expect(bands.totals).toEqual([100_000n, 0n, 0n, 200_000n, 0n]);
  });

  it('charges no facility fee for the days before the books opened', async () => {
    const p = await ownerA.credit.previewFacilityFee({ accountId: creditAccountA, asOf: '2026-08-31' });
    const overdue = p.accruals.find((a) => a.dueDate === '2026-06-01');
    // Time runs from the opening day, not from 1 June: 1 → 31 August is 29
    // days on 30E/360 (the 31st counts as the 30th); from 1 June it is 89.
    expect(overdue?.elapsedDays30).toBe(29);
  });

  it('opens the supplier\'s bill unpaid; a payment allocates to it; the invoice sweep leaves it alone', async () => {
    const d = await accountsA.caller.books.supplierPaymentDraft({ supplierId: supplierA });
    const inv = d.invoices.find((i) => i.invoiceRef === 'OLD-0091');
    expect(inv).toMatchObject({ outstandingMinor: '100000', locationId: outletA });

    const s = await sweepSupplierInvoices(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    expect(s.outcomes.map((o) => o.sourceId)).not.toContain(inv!.id);
    expect((await linesFor(tenantA, 'supplier_invoice', inv!.id)).rows).toBe(0);

    const pay = await accountsA.caller.books.recordSupplierPayment({
      idempotencyKey: uuidv7(), supplierId: supplierA, paidOn: '2026-08-10', paidFrom: 'BANK', reference: 'TRF-OLD',
      locationId: rootA, allocations: [{ invoiceId: inv!.id, amountMinor: '40000' }],
    });
    expect(pay.posting).toMatchObject({ status: 'posted' });
    expect(await balanceOf(tenantA, '2100', outletA)).toBe(-60_000n);
    const after = await accountsA.caller.books.supplierPaymentDraft({ supplierId: supplierA });
    expect(after.invoices.find((i) => i.id === inv!.id)).toMatchObject({ outstandingMinor: '60000' });
  });

  it('the receivables control equals the customers\' ledger', async () => {
    const ledger = await h.db.withTenant(tenantA, async (tx) => BigInt((await tx.query<{ s: string }>(
      `select coalesce(sum(amount_minor), 0)::text as s from app.credit_entry`)).rows[0]!.s));
    expect(await balanceOf(tenantA, '1400')).toBe(ledger);
  });
});

// ---------------------------------------------------------------------------
// Stock adjustments and transfers
// ---------------------------------------------------------------------------

describe('stock adjustments and transfers', () => {
  const D = '2026-08-15';
  let shortage: string;
  let unit: bigint;

  it('post nothing until the costing method is confirmed (Q16)', async () => {
    // 100 counted at 2,000.0000 minor each.
    await move(ownerA, tenantA, outletA, productA, 100n, 'OPENING', AS_AT, 20_000_000n);
    shortage = await move(ownerA, tenantA, outletA, productA, -2n, 'COUNT_ADJUST', D);
    const r = await sweepStockAdjustments(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    expect(r.examined).toBe(0);
    expect((await linesFor(tenantA, 'stock_adjustment', shortage)).rows).toBe(0);
  });

  it('a count shortage is Dr Stock adjustments / Cr Inventory at the weighted average, the reason on the line', async () => {
    await confirmPolicy(accountsA.caller);
    unit = 2_000n;
    const r = await sweepStockAdjustments(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    expect(r.outcomes.find((o) => o.sourceId === shortage)?.result.status).toBe('posted');
    const j = await linesFor(tenantA, 'stock_adjustment', shortage);
    expect(j.at('5200', outletA)).toBe(2n * unit);
    expect(j.at('1300', outletA)).toBe(-2n * unit);
    expect(j.total).toBe(0n);
    const memo = await h.db.withTenant(tenantA, async (tx) => (await tx.query<{ memo: string }>(
      `select l.memo from app.journal_line l join app.journal_entry e on e.tenant_id = l.tenant_id and e.id = l.journal_entry_id
         join app.gl_account a on a.tenant_id = l.tenant_id and a.id = l.account_id
        where e.source_id = $1 and a.code = '5200'`, [shortage])).rows[0]!.memo);
    expect(memo).toBe('DAMAGE');
  });

  it('an overage with a stated cost is valued at it; a write-off at the average', async () => {
    const over = await move(ownerA, tenantA, outletA, productA, 1n, 'CORRECTION', D, 30_000_000n);
    const lost = await move(ownerA, tenantA, outletA, productA, -1n, 'WRITE_OFF', D);
    await sweepStockAdjustments(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    const o = await linesFor(tenantA, 'stock_adjustment', over);
    expect(o.at('1300', outletA)).toBe(3_000n);
    expect(o.at('5200', outletA)).toBe(-3_000n);
    const expected = await h.db.withTenant(tenantA, (tx) => costOfMovementIds(tx, [lost], D));
    // (100 × 2,000 + 1 × 3,000) / 101, rounded half-up.
    expect(expected).toBe(2_010n);
    expect((await linesFor(tenantA, 'stock_adjustment', lost)).at('5200', outletA)).toBe(expected);
  });

  it('a transfer leaves at the sender\'s average, sits in transit at head office, and lands at the receiver', async () => {
    const out = await move(ownerA, tenantA, outletA, productA, -10n, 'TRANSFER_OUT', D);
    const r1 = await sweepStockTransfers(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    expect(r1.outcomes.find((x) => x.sourceId === out)?.result.status).toBe('posted');
    const value = await h.db.withTenant(tenantA, (tx) => costOfMovementIds(tx, [out], D));
    const o = await linesFor(tenantA, 'stock_transfer', out);
    expect(o.at('1300', outletA)).toBe(-value);
    expect(o.at('1350', rootA)).toBe(value);
    expect(o.at('1900', outletA)).toBe(value);
    expect(o.at('1900', rootA)).toBe(-value);
    // No income account, at either end.
    expect([...o.net.keys()].filter((c) => c.startsWith('4'))).toEqual([]);
    expect(await balanceOf(tenantA, '1350')).toBe(value);

    // Received at head office with no cost stated: the network average.
    const inn = await move(ownerA, tenantA, rootA, productA, 10n, 'TRANSFER_IN', '2026-08-17');
    await sweepStockTransfers(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    const i = await linesFor(tenantA, 'stock_transfer', inn);
    expect(i.at('1300', rootA)).toBe(value);
    expect(i.at('1350', rootA)).toBe(-value);
    // Nothing is on the road, and nothing is left in transit.
    expect(await balanceOf(tenantA, '1350')).toBe(0n);
    expect(await balanceOf(tenantA, '1900')).toBe(0n);
  });

  it('a received cost that differs from what left stays visible in transit', async () => {
    const out = await move(ownerA, tenantA, outletA, productA, -1n, 'TRANSFER_OUT', D);
    const inn = await move(ownerA, tenantA, rootA, productA, 1n, 'TRANSFER_IN', D, 25_000_000n);
    await sweepStockTransfers(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    const left = (await linesFor(tenantA, 'stock_transfer', out)).at('1350', rootA);
    const came = -(await linesFor(tenantA, 'stock_transfer', inn)).at('1350', rootA);
    expect(came).toBe(2_500n);
    expect(await balanceOf(tenantA, '1350')).toBe(left - came);
  });

  it('a product with nothing to average opens an exception, and posts nothing', async () => {
    const other = await anotherProduct(tenantA, [productA]);
    const m = await move(ownerA, tenantA, outletA, other, 3n, 'COUNT_ADJUST', D);
    const r = await sweepStockAdjustments(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    expect(r.outcomes.find((o) => o.sourceId === m)?.result.status).toBe('exception');
    const ex = await h.db.withTenant(tenantA, async (tx) => (await tx.query<{ detail: string }>(
      `select error_detail as detail from app.posting_exception where source_id = $1 and resolved_at is null`, [m])).rows);
    expect(ex[0]?.detail).toMatch(/no costed receipt/);
    expect((await linesFor(tenantA, 'stock_adjustment', m)).rows).toBe(0);
  });

  it('a second sweep posts nothing twice', async () => {
    const before = await balanceOf(tenantA, '5200');
    const r = await sweepStockAdjustments(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    expect(r.posted).toBe(0);
    expect(await balanceOf(tenantA, '5200')).toBe(before);
  });

  it('the balance sheet still balances', async () => {
    const bs = await accountsA.caller.ledger.balanceSheetAsAt({ asAt: '2026-08-31' });
    expect(bs.balanced).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// An outlet stocked only by transfers
// ---------------------------------------------------------------------------

describe('an outlet stocked only by transfers can cost what it holds', () => {
  let p: string;
  let lost: string;

  it('its average counts what it was sent, at the value the transfer posted at', async () => {
    const used = await anotherProduct(tenantA, [productA]);
    p = await anotherProduct(tenantA, [productA, used]);
    // Bought (counted) only at the outlet: 10 at 3,000.
    await move(ownerA, tenantA, outletA, p, 10n, 'OPENING', AS_AT, 30_000_000n);
    await move(ownerA, tenantA, outletA, p, -4n, 'TRANSFER_OUT', '2026-08-15');
    const inn = await move(ownerA, tenantA, rootA, p, 4n, 'TRANSFER_IN', '2026-08-16');
    await sweepStockTransfers(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    expect((await linesFor(tenantA, 'stock_transfer', inn)).at('1300', rootA)).toBe(12_000n);

    // Head office never bought it. Before, this refused: "no costed receipt".
    lost = await move(ownerA, tenantA, rootA, p, -1n, 'WRITE_OFF', '2026-08-18');
    expect(await h.db.withTenant(tenantA, (tx) => costOfMovementIds(tx, [lost], '2026-08-18'))).toBe(3_000n);
    const r = await sweepStockAdjustments(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    expect(r.outcomes.find((o) => o.sourceId === lost)?.result.status).toBe('posted');
    const j = await linesFor(tenantA, 'stock_adjustment', lost);
    expect(j.at('5200', rootA)).toBe(3_000n);
    expect(j.at('1300', rootA)).toBe(-3_000n);
  });

  it('a transfer dated after the issue does not count toward it', async () => {
    await expect(h.db.withTenant(tenantA, (tx) => costOfMovementIds(tx, [lost], '2026-08-15')))
      .rejects.toThrow(/no costed receipt, opening count or valued transfer/);
  });

  it('the margin report and the management P&L see the same basis', async () => {
    const rows = await h.db.withTenant(tenantA, (tx) => loadCostBasis(tx, [rootA], '2026-08-01', '2026-08-31'));
    const basis = costBasisByLocation(rows.filter((x) => x.product_id === p));
    // 4 sent at 12,000, one written off: 3 on the shelf at 3,000 each.
    expect(basis.get(rootA)).toMatchObject({ onHandValueMinor: 9_000n, missingBasisCount: 0, costedProductCount: 1 });
  });
});

describe('withTransferIns, by example', () => {
  const row: CostBasisRow = {
    location_id: 'L', product_id: 'P', qty_scale: 2, costed_in_qty: '1000', in_qty_cost_e4: '20000000000',
    on_hand_qty: '1500', period_sold_qty: '0', period_returned_qty: '0',
  };
  const sent = (over: Partial<TransferInValue>): TransferInValue => ({
    movementId: 'm', locationId: 'L', productId: 'P', businessDate: '2026-08-01', qty: 500n, qtyScale: 2,
    valueMinor: 15_000n, ...over,
  });

  it('adds what was sent to the costed pool, and nothing else', () => {
    // 10 units at 2,000 bought; 5 units sent worth 15,000 → 15 units worth 35,000.
    const [r] = withTransferIns([row], [sent({}), sent({ locationId: 'X' }), sent({ valueMinor: null })]);
    expect(r).toMatchObject({ costed_in_qty: '1500', in_qty_cost_e4: '35000000000', on_hand_qty: '1500' });
    expect(costBasisByLocation([r!]).get('L')?.onHandValueMinor).toBe(35_000n);
    expect(row.costed_in_qty).toBe('1000');
  });

  it('gives a row with no purchases of its own a basis', () => {
    const [r] = withTransferIns([{ ...row, costed_in_qty: '0', in_qty_cost_e4: '0', on_hand_qty: '500' }], [sent({})]);
    expect(costBasisByLocation([r!]).get('L')).toMatchObject({ onHandValueMinor: 15_000n, missingBasisCount: 0 });
  });
});

// ---------------------------------------------------------------------------
// Tenant isolation (CLAUDE.md §2.7 category 3)
// ---------------------------------------------------------------------------

describe('tenant isolation', () => {
  it('[isolation:books.openingDraft] B\'s customers and suppliers are not offered to A', async () => {
    const d = await accountsA.caller.books.openingDraft();
    expect(d.customers.map((c) => c.id)).not.toContain(customerB);
    expect(d.suppliers.map((s) => s.id)).not.toContain(supplierB);
    expect(d.locations.map((l) => l.id)).toContain(outletA);
    expect(d.locations.map((l) => l.id)).not.toContain(outletB);
    const db = await accountsB.caller.books.openingDraft();
    expect(db.customers.map((c) => c.id)).toContain(customerB);
    expect(db.customers.map((c) => c.id)).not.toContain(customerA);
  });

  it('isolation — recording an opening balance: naming B\'s customer or supplier answers as a stranger would', async () => {
    const base = {
      asAt: AS_AT, statedCapitalMinor: '0', retainedEarningsMinor: '1',
    };
    const ghost = await accountsB.caller.books.recordOpeningBalance({
      ...base, idempotencyKey: uuidv7(),
      receivables: [{ customerId: uuidv7(), locationId: outletB, amountMinor: '1', dueDate: AS_AT }],
    }).catch((e: Error) => e.message.replace(/[0-9a-f-]{36}/g, 'ID'));
    const named = await accountsB.caller.books.recordOpeningBalance({
      ...base, idempotencyKey: uuidv7(),
      receivables: [{ customerId: customerA, locationId: outletB, amountMinor: '1', dueDate: AS_AT }],
    }).catch((e: Error) => e.message.replace(/[0-9a-f-]{36}/g, 'ID'));
    expect(named).toBe(ghost);
    expect(named).toMatch(/NO_CREDIT_ACCOUNT/);

    const supplierGhost = await accountsB.caller.books.recordOpeningBalance({
      ...base, idempotencyKey: uuidv7(),
      payables: [{ supplierId: uuidv7(), locationId: outletB, invoiceRef: 'X-1', invoiceDate: AS_AT, dueDate: AS_AT, amountMinor: '1' }],
    }).catch((e: Error) => e.message.replace(/[0-9a-f-]{36}/g, 'ID'));
    const supplierNamed = await accountsB.caller.books.recordOpeningBalance({
      ...base, idempotencyKey: uuidv7(),
      payables: [{ supplierId: supplierA, locationId: outletB, invoiceRef: 'X-1', invoiceDate: AS_AT, dueDate: AS_AT, amountMinor: '1' }],
    }).catch((e: Error) => e.message.replace(/[0-9a-f-]{36}/g, 'ID'));
    expect(supplierNamed).toBe(supplierGhost);
    expect(supplierNamed).toMatch(/SUPPLIER_NOT_FOUND/);
  });

  it('isolation — the stock sweeps: A\'s sweep never posts or values B\'s movements', async () => {
    await move(ownerB, tenantB, outletB, productB, 50n, 'OPENING', AS_AT, 10_000_000n);
    const bAdj = await move(ownerB, tenantB, outletB, productB, -1n, 'COUNT_ADJUST', '2026-08-15');
    const bOut = await move(ownerB, tenantB, outletB, productB, -1n, 'TRANSFER_OUT', '2026-08-15');
    // A's costing is confirmed; B's is not.
    const a1 = await sweepStockAdjustments(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    const a2 = await sweepStockTransfers(h.db, sweepOpts(tenantA, accountsA.identity.userId));
    expect([...a1.outcomes, ...a2.outcomes].map((o) => o.sourceId)).not.toContain(bAdj);
    expect([...a1.outcomes, ...a2.outcomes].map((o) => o.sourceId)).not.toContain(bOut);
    expect((await sweepStockAdjustments(h.db, sweepOpts(tenantB, accountsB.identity.userId))).examined).toBe(0);

    // Once B confirms its own method, B's movements post in B's books, valued on B's receipts alone.
    await confirmPolicy(accountsB.caller);
    await sweepStockAdjustments(h.db, sweepOpts(tenantB, accountsB.identity.userId));
    expect((await linesFor(tenantB, 'stock_adjustment', bAdj)).at('5200', outletB)).toBe(1_000n);
    expect((await linesFor(tenantA, 'stock_adjustment', bAdj)).rows).toBe(0);
  });

  it('isolation — a transfer\'s value: B\'s transfers and purchases never enter A\'s', async () => {
    const bIn = await move(ownerB, tenantB, rootB, productB, 1n, 'TRANSFER_IN', '2026-08-20');
    const seenByA = await h.db.withTenant(tenantA, (tx) => transferInValues(tx, { movementIds: [bIn] }));
    expect(seenByA).toEqual([]);
    expect(await h.db.withTenant(tenantA, (tx) => transferInValues(tx, { productIds: [productB] }))).toEqual([]);
    // Valued in B from B's own opening count alone: 1 at 1,000.
    const inB = await h.db.withTenant(tenantB, (tx) => transferInValues(tx, { movementIds: [bIn] }));
    expect(inB.map((x) => x.valueMinor)).toEqual([1_000n]);
    const basisA = await h.db.withTenant(tenantA, (tx) => loadCostBasis(tx, [rootA, outletA], '2026-08-01', '2026-08-31'));
    expect(basisA.some((r) => r.product_id === productB)).toBe(false);
  });

  it('isolation — B\'s opening charges never reach A\'s ageing or exposure', async () => {
    const before = await h.db.withTenant(tenantA, (tx) => ageingBands(tx, AS_AT, [30, 60, 90]));
    const ob = await accountsB.caller.books.recordOpeningBalance({
      idempotencyKey: uuidv7(), asAt: AS_AT, statedCapitalMinor: '0', retainedEarningsMinor: '50777',
      receivables: [{ customerId: customerB, locationId: outletB, amountMinor: '777', dueDate: AS_AT }],
    });
    expect(ob.posting).toMatchObject({ status: 'posted' });
    const after = await h.db.withTenant(tenantA, (tx) => ageingBands(tx, AS_AT, [30, 60, 90]));
    expect(after.totals).toEqual(before.totals);
    const seen = await h.db.withTenant(tenantA, async (tx) => (await tx.query(
      `select 1 from app.credit_entry where source_id = $1`, [(ob as { openingId: string }).openingId])).rows.length);
    expect(seen).toBe(0);
  });
});
