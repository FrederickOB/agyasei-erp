/**
 * THE BALANCE SHEET AS AT A DATE — end to end, on the DRAFT dev chart.
 *
 * Sales, a goods receipt carrying input tax and an expense that overdraws the
 * bank go through their real routers and sweeps. Two events have no producer
 * in the product yet, so they are posted through the existing rules:
 *   · a customer paying AHEAD (no payment sweep exists — the credit
 *     sub-ledger's payments do not post), via `paymentEntry`;
 *   · an expense in the PREVIOUS fiscal year, via `expenseEntry` against a
 *     prior-year calendar this test adds.
 *
 * Then the sheet is read over the router and asserted line by line:
 * profit for the year, retained earnings from the unclosed prior year,
 * customer deposits, tax net, the overdraft, and balanced = true without a
 * close. And for §2.7 category 3: tenant B's books are nowhere in A's sheet.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  expenseEntry,
  paymentEntry,
  postDocument,
  seedDevLedger,
  sweepExpenses,
  sweepGoodsReceipts,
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
let outletA: string;
let outletB: string;
let productA: string;
let customerA: string;
let ownerA: Caller;
let accountsA: { identity: VerifiedIdentity; caller: Caller };
let accountsB: Caller;
let counterA: Caller;

const DAY = '2026-08-20';
const AS_AT = '2026-12-14';

type Sheet = Awaited<ReturnType<Caller['ledger']['balanceSheetAsAt']>>;
const byKind = (s: Sheet, kind: string) => s.lines.filter((l) => l.kind === kind);
const sum = (xs: readonly { amountMinor: string }[]) => xs.reduce((a, x) => a + BigInt(x.amountMinor), 0n);

/** Σ(debit − credit) on one draft account code, as at a date. */
async function netOf(tenantId: string, code: string, asAt: string): Promise<bigint> {
  return h.db.withTenant(tenantId, async (tx) => {
    const r = await tx.query<{ n: string }>(
      `select coalesce(sum(l.debit_minor - l.credit_minor), 0)::text n
         from app.journal_line l
         join app.journal_entry e on e.tenant_id = l.tenant_id and e.id = l.journal_entry_id
         join app.gl_account a on a.tenant_id = l.tenant_id and a.id = l.account_id
        where a.code = $1 and e.status = 'posted' and e.document_date <= $2::date`,
      [code, asAt],
    );
    return BigInt(r.rows[0]!.n);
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

let receiptSeq = 0;
async function sell(caller: Caller, tenantId: string, locationId: string, productId: string, credit: boolean) {
  receiptSeq += 1;
  await caller.sales.createSale(await h.legacySale({
    idempotencyKey: uuidv7(), locationId, priceListCode: 'WHOLESALE',
    receiptNo: `BS-${String(receiptSeq).padStart(5, '0')}`, businessDate: DAY,
    tender: credit ? 'CREDIT' : 'CASH',
    ...(credit ? { customerId: customerA } : {}),
    lines: [{ productId, qty: '4' }],
  }));
  void tenantId;
}

beforeAll(async () => {
  h = await createApiHarness();
  tenantA = await h.provisionTenant('bs-a');
  tenantB = await h.provisionTenant('bs-b');
  await h.applyTemplate(tenantA, true);
  await h.applyTemplate(tenantB, true);
  for (const t of [tenantA, tenantB]) {
    const seeded = await h.db.withTenant(t, (tx) => seedDevLedger(tx, t));
    expect(seeded.unmappedRequired).toEqual([]);
  }
  rootA = await h.locationByCode(tenantA, 'ROOT');
  outletA = await h.locationByCode(tenantA, 'OUT-01');
  outletB = (await h.firstOutlet(tenantB)).id;
  productA = (await h.pickProduct(tenantA)).id;
  await h.seedWholesalePrice(tenantA, productA, 55_000_000n);

  ownerA = h.callerFor(await h.identityFor(tenantA, { locs: [rootA, outletA] }));
  const accountsIdentity = await h.principal(tenantA, { roleRef: 'accounts', scopeLocationId: rootA });
  accountsA = { identity: accountsIdentity, caller: h.callerFor(accountsIdentity) };
  counterA = h.callerFor(await h.principal(tenantA, { roleRef: 'counter_staff', scopeLocationId: outletA }));
  const rootB = await h.rootLocation(tenantB);
  accountsB = h.callerFor(await h.principal(tenantB, { roleRef: 'accounts', scopeLocationId: rootB }));

  const account = await ownerA.credit.openAccount({
    idempotencyKey: uuidv7(),
    newCustomer: { code: 'BS-C1', name: 'Pays Ahead Ltd' },
    termsDays: 30, feeRateBpPerMonth: 200, creditLimitMinor: '99999999999',
  });
  customerA = account.customerId;

  const postedBy = accountsA.identity.userId;
  const opts = { tenantId: tenantA, postedBy, postingRuleVersion: 1 };

  // ── Trade, through the routers ──────────────────────────────────────────
  await sell(ownerA, tenantA, outletA, productA, false); // cash
  await sell(ownerA, tenantA, outletA, productA, true); // on credit, to customerA
  const supplier = await supplierByRef(tenantA, 'GHACEM');
  await ownerA.receiving.recordReceipt({
    idempotencyKey: uuidv7(), supplierId: supplier, locationId: outletA, businessDate: DAY,
    supplierInvoiceRef: 'INV-BS-1',
    lines: [{ lineNo: 1, productId: productA, uomId: await buyableStockingUom(tenantA, productA),
      qtyReceived: '10', qtyStock: '10', unitCostE4: '250000000' }],
    taxes: [{ taxCode: 'GH.VAT.STD', taxMinor: '37500' }],
  } as Parameters<Caller['receiving']['recordReceipt']>[0]);
  // Rent from the bank, with nothing in it: the bank goes into credit.
  await ownerA.expenses.record({
    idempotencyKey: uuidv7(), expenseDate: DAY, locationId: outletA,
    category: { name: 'Rent' }, amount: '1500.00', paidFrom: 'BANK',
  });
  // An entry dated AFTER the sheet's date, which it must not see.
  await ownerA.expenses.record({
    idempotencyKey: uuidv7(), expenseDate: '2027-01-10', locationId: outletA,
    category: { name: 'Rent' }, amount: '99.00', paidFrom: 'CASH',
  });
  await sweepSettledSales(h.db, opts);
  await sweepGoodsReceipts(h.db, opts);
  await sweepExpenses(h.db, opts);

  // ── The customer pays far more than they owe (no payment sweep yet) ─────
  const owed = await netOf(tenantA, '1400', AS_AT);
  expect(owed).toBeGreaterThan(0n);
  const paid = await postDocument(h.db, paymentEntry({
    paymentId: uuidv7(), businessDate: '2026-08-25',
    receivingLocationId: outletA, obligationLocationId: outletA,
    customerId: customerA, amountMinor: owed + 20_000n, instrument: 'CASH',
  }), opts);
  expect(paid).toMatchObject({ status: 'posted' });

  // ── A prior fiscal year with one expense in it, never closed ─────────────
  await h.db.withTenant(tenantA, async (tx) => {
    await tx.query(
      `insert into app.fiscal_year (tenant_id, fy_code, starts_on, ends_on) values ($1,'FY26','2025-08-01','2026-07-31')`,
      [tenantA]);
    await tx.query(`insert into app.gl_counter (tenant_id, fy_code) values ($1,'FY26')`, [tenantA]);
    await tx.query(
      `insert into app.accounting_period (tenant_id, id, fy_code, seq, starts_on, ends_on)
       values ($1,$2,'FY26',12,'2026-07-01','2026-07-31')`, [tenantA, uuidv7()]);
    // The draft's mappings start on 1 August 2026; the earlier year gets its
    // own, ending where they begin, to the same accounts.
    await tx.query(
      `insert into app.gl_account_mapping
         (tenant_id, id, posting_role, scope_kind, account_id, mapping_set_version, effective_from, effective_to)
       select tenant_id, gen_random_uuid(), posting_role, 'tenant', account_id, mapping_set_version,
              '2025-08-01', '2026-08-01'
         from app.gl_account_mapping
        where posting_role in ('OPERATING_EXPENSE','TILL_CASH') and scope_kind = 'tenant'`);
  });
  const categoryId = await h.db.withTenant(tenantA, async (tx) =>
    (await tx.query<{ id: string }>(`select id from app.expense_category order by created_at limit 1`)).rows[0]!.id);
  const prior = await postDocument(h.db, expenseEntry({
    expenseId: uuidv7(), locationId: outletA, businessDate: '2026-07-15',
    expenseCategoryId: categoryId, amountMinor: 4_000n, paidFrom: 'CASH',
  }), opts);
  expect(prior).toMatchObject({ status: 'posted' });

  // ── Tenant B: books of its own, which A must never see ───────────────────
  const productB = (await h.pickProduct(tenantB)).id;
  await h.seedWholesalePrice(tenantB, productB, 77_000_000n);
  const ownerB = h.callerFor(await h.identityFor(tenantB, { locs: [outletB] }));
  await sell(ownerB, tenantB, outletB, productB, false);
  const rootB2 = await h.rootLocation(tenantB);
  const bAccounts = await h.principal(tenantB, { roleRef: 'accounts', scopeLocationId: rootB2 });
  await sweepSettledSales(h.db, { tenantId: tenantB, postedBy: bAccounts.userId, postingRuleVersion: 1 });
}, 300_000);

afterAll(async () => {
  await h?.close();
});

describe('the balance sheet as at a date', () => {
  let sheet: Sheet;
  beforeAll(async () => {
    sheet = await accountsA.caller.ledger.balanceSheetAsAt({ asAt: AS_AT });
  });

  it('balances without a year-end close, and says which year it is in', () => {
    expect(sheet.balanced).toBe(true);
    expect(sheet.differenceMinor).toBe('0');
    expect(sheet.assetMinor).toBe(sheet.equityAndLiabilitiesMinor);
    expect(sheet.fiscalYear.code).toBe('FY27');
    expect(sheet.indicative).toBe(false);
  });

  it('profit for the year is this year\'s revenue less expenses — and nothing dated after the date', async () => {
    const pl = await h.db.withTenant(tenantA, async (tx) => {
      const r = await tx.query<{ n: string }>(
        `select coalesce(sum(l.credit_minor - l.debit_minor), 0)::text n
           from app.journal_line l
           join app.journal_entry e on e.tenant_id = l.tenant_id and e.id = l.journal_entry_id
           join app.gl_account a on a.tenant_id = l.tenant_id and a.id = l.account_id
          where a.account_type in ('INCOME','EXPENSE') and e.status = 'posted'
            and e.document_date between '2026-08-01' and $1::date`, [AS_AT]);
      return BigInt(r.rows[0]!.n);
    });
    expect(sum(byKind(sheet, 'profit_for_year'))).toBe(pl);
  });

  it('the earlier year\'s unclosed result is retained earnings: the prior-year loss of 4,000', () => {
    expect(sum(byKind(sheet, 'retained_earnings'))).toBe(-4_000n);
  });

  it('the customer who paid ahead is a deposit, and receivables are shown before it', () => {
    expect(sum(byKind(sheet, 'customer_deposits'))).toBe(20_000n);
    // Receivables sit on the "Trade receivables" statement line (1400 with
    // the credit-loss allowance, 1410) once the chart maps them to it.
    const ar = sheet.lines.find((l) => l.code === '1400' || l.key === 'line:BS.TR')!;
    expect(BigInt(ar.amountMinor)).toBe(0n); // their debt is fully covered, the rest is a liability
  });

  it('input tax and output tax are one net line', async () => {
    const tax = byKind(sheet, 'net_tax');
    expect(tax).toHaveLength(1);
    const net = (await netOf(tenantA, '1500', AS_AT)) + (await netOf(tenantA, '2200', AS_AT));
    expect(BigInt(tax[0]!.amountMinor)).toBe(net > 0n ? net : -net);
    expect(tax[0]!.section).toBe(net > 0n ? 'ASSET' : 'LIABILITY');
    expect(sheet.lines.some((l) => l.code === '1500' || l.code === '2200')).toBe(false);
  });

  it('the overdrawn bank is a liability, never negative cash', () => {
    const od = byKind(sheet, 'overdraft');
    expect(od).toHaveLength(1);
    expect(od[0]!.section).toBe('LIABILITY');
    expect(od[0]!.amountMinor).toBe('150000');
    expect(sheet.lines.some((l) => l.section === 'ASSET' && BigInt(l.amountMinor) < 0n && l.code === '1200')).toBe(false);
  });

  it('every reclassification is listed, so the reader sees what moved', () => {
    expect(sheet.reclassifications.map((r) => r.kind).sort()).toEqual(['customer_deposits', 'net_tax', 'overdraft']);
  });

  it('a sheet dated in the earlier year shows that year\'s loss as ITS profit for the year', async () => {
    const earlier = await accountsA.caller.ledger.balanceSheetAsAt({ asAt: '2026-07-31' });
    expect(earlier.fiscalYear.code).toBe('FY26');
    expect(sum(byKind(earlier, 'profit_for_year'))).toBe(-4_000n);
    expect(byKind(earlier, 'retained_earnings')).toHaveLength(0);
    expect(earlier.balanced).toBe(true);
  });

  it('a date in no fiscal year is refused by name rather than guessed', async () => {
    await expect(accountsA.caller.ledger.balanceSheetAsAt({ asAt: '2031-01-01' }))
      .rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringMatching(/NO_FISCAL_YEAR/) });
  });

  it('a sheet narrowed to a location says it is indicative', async () => {
    const one = await accountsA.caller.ledger.balanceSheetAsAt({ asAt: AS_AT, locationIds: [outletA] });
    expect(one.indicative).toBe(true);
    expect(one.balanced).toBe(true);
  });

  it('counter staff cannot read it — gl.view is Accounts\'', async () => {
    await expect(counterA.ledger.balanceSheetAsAt({ asAt: AS_AT })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('tenant isolation (§2.7 category 3)', () => {
  it('[isolation:ledger.balanceSheetAsAt] A\'s sheet is A\'s ledger exactly; B\'s accounts and locations are nowhere', async () => {
    // 1. B really has posted books — read with an explicit tenant predicate.
    const bLines = await h.db.withTenant(tenantB, async (tx) =>
      (await tx.query<{ n: string }>(
        `select count(*)::text n from app.journal_line where tenant_id = $1`, [tenantB])).rows[0]!.n);
    expect(Number(bLines)).toBeGreaterThan(0);
    const bSheet = await accountsB.ledger.balanceSheetAsAt({ asAt: AS_AT });
    expect(bSheet.lines.length).toBeGreaterThan(1);

    // 2. A's sheet carries only A's account ids, and A's totals are A's.
    const a = await accountsA.caller.ledger.balanceSheetAsAt({ asAt: AS_AT });
    const aIds = await h.db.withTenant(tenantA, async (tx) =>
      new Set((await tx.query<{ id: string }>(`select id from app.gl_account where tenant_id = $1`, [tenantA])).rows.map((r) => r.id)));
    for (const l of a.lines) for (const id of l.accountIds) expect(aIds.has(id)).toBe(true);
    const bIds = new Set(bSheet.lines.flatMap((l) => l.accountIds));
    for (const l of a.lines) for (const id of l.accountIds) expect(bIds.has(id)).toBe(false);
    expect(a.assetMinor).not.toBe(bSheet.assetMinor);

    // 3. Naming B's outlet answers exactly as a location that does not exist.
    const viaB = await accountsA.caller.ledger.balanceSheetAsAt({ asAt: AS_AT, locationIds: [outletB] });
    const viaNothing = await accountsA.caller.ledger.balanceSheetAsAt({ asAt: AS_AT, locationIds: [uuidv7()] });
    expect(viaB).toEqual(viaNothing);
  });
});
