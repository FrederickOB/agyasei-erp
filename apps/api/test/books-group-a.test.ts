/**
 * BOOKS, GROUP A — postings derived from documents the system already holds.
 *
 * Goods receipts (with the supplier's input tax, when the tenant captures it),
 * expenses and their voids, credit write-offs and returned pay periods are
 * recorded through their REAL routers (or, for payroll, through the bureau
 * import path the database enforces), swept into the ledger, and asserted
 * account by account against the DRAFT dev chart (seedDevLedger).
 *
 *   1000 Till · 1010 MoMo · 1200 Bank · 1300 Inventory · 1400 AR
 *   1500 Input tax · 2150 GRNI · 5100 PPV · 6150 Bad debts · 6600 Opex
 *
 * The purchase-tax switch is tenant configuration (§2.9): it changes what
 * the receiving form ASKS for, never what the server accepts — a receipt
 * recorded offline before the switch flipped must still land.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  seedDevLedger,
  sweepExpenses,
  sweepGoodsReceipts,
  sweepPayroll,
  sweepWriteOffs,
  uuidv7,
  type DocumentSweepResult,
} from '@erp/db';
import { lineNetMinor } from '@erp/money';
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
let uomA: string;
let productB: string;
let uomB: string;
let supplierA: string;
let supplierB: string;
let creditCustomerA: string;
let creditAccountA: string;

let ownerA: Caller;
let ownerB: Caller;
let accountsA: { identity: VerifiedIdentity; caller: Caller };
let counterA: Caller;

const DAY = '2026-08-20';

async function sweepAll(tenantId: string, postedBy: string): Promise<Record<string, DocumentSweepResult>> {
  const opts = { tenantId, postedBy, postingRuleVersion: 1 };
  return {
    receipts: await sweepGoodsReceipts(h.db, opts),
    expenses: await sweepExpenses(h.db, opts),
    writeOffs: await sweepWriteOffs(h.db, opts),
    payroll: await sweepPayroll(h.db, opts),
  };
}

/** Net movement (debit − credit) per account code, for one source document. */
async function linesFor(tenantId: string, sourceKind: string, sourceId: string) {
  return h.db.withTenant(tenantId, async (tx) => {
    const r = await tx.query<{ code: string; net: string; location_id: string }>(
      `select a.code, (sum(l.debit_minor) - sum(l.credit_minor))::text as net, l.location_id
         from app.journal_entry e
         join app.journal_line l on l.tenant_id = e.tenant_id and l.journal_entry_id = e.id
         join app.gl_account a on a.tenant_id = l.tenant_id and a.id = l.account_id
        where e.source_kind = $1 and e.source_id = $2 and e.status = 'posted'
        group by a.code, l.location_id order by a.code`,
      [sourceKind, sourceId],
    );
    return {
      net: new Map(r.rows.map((x) => [x.code, BigInt(x.net)])),
      locations: [...new Set(r.rows.map((x) => x.location_id))],
    };
  });
}

async function openExceptions(tenantId: string, sourceKind: string, sourceId: string): Promise<string[]> {
  return h.db.withTenant(tenantId, async (tx) => {
    const r = await tx.query<{ reason: string }>(
      `select coalesce(error_detail, error_code) as reason from app.posting_exception
        where source_kind = $1 and source_id = $2 and resolved_at is null`,
      [sourceKind, sourceId],
    );
    return r.rows.map((x) => x.reason);
  });
}

async function buyableStockingUom(tenantId: string, productId: string): Promise<string> {
  return h.db.withTenant(tenantId, async (tx) => {
    const res = await tx.query<{ uom_id: string }>(
      `select pu.uom_id from app.product_uom pu
        join app.product p on p.tenant_id = pu.tenant_id and p.id = pu.product_id
       where pu.product_id = $1 and pu.uom_id = p.stocking_uom_id
         and pu.deleted_at is null and pu.can_buy`,
      [productId],
    );
    const id = res.rows[0]?.uom_id;
    if (!id) throw new Error('the template did not seed a buyable stocking unit');
    return id;
  });
}

async function supplierByRef(tenantId: string, ref: string): Promise<string> {
  return h.db.withTenant(tenantId, async (tx) => {
    const res = await tx.query<{ id: string }>(
      `select id from app.supplier where origin_ref = $1 and deleted_at is null`,
      [`supplier:${ref}`],
    );
    const id = res.rows[0]?.id;
    if (!id) throw new Error(`no template supplier ${ref}`);
    return id;
  });
}

function receipt(over: Record<string, unknown> = {}) {
  return {
    idempotencyKey: uuidv7(),
    supplierId: supplierA,
    locationId: outletA,
    businessDate: DAY,
    supplierInvoiceRef: `INV-${uuidv7().slice(-6)}`,
    lines: [{
      lineNo: 1, productId: productA, uomId: uomA,
      qtyReceived: '10', qtyStock: '10', unitCostE4: '250000000',
    }],
    ...over,
  } as Parameters<Caller['receiving']['recordReceipt']>[0];
}

let saleSeq = 0;

beforeAll(async () => {
  h = await createApiHarness();
  tenantA = await h.provisionTenant('books-a');
  tenantB = await h.provisionTenant('books-b');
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
  uomA = await buyableStockingUom(tenantA, productA);
  productB = (await h.pickProduct(tenantB)).id;
  uomB = await buyableStockingUom(tenantB, productB);
  supplierA = await supplierByRef(tenantA, 'GHACEM');
  supplierB = await supplierByRef(tenantB, 'GHACEM');
  await h.seedWholesalePrice(tenantA, productA, 55_000_000n);

  ownerA = h.callerFor(await h.identityFor(tenantA, { locs: [rootA, outletA] }));
  ownerB = h.callerFor(await h.identityFor(tenantB, { locs: [outletB] }));
  const accountsIdentity = await h.principal(tenantA, { roleRef: 'accounts', scopeLocationId: rootA });
  accountsA = { identity: accountsIdentity, caller: h.callerFor(accountsIdentity) };
  counterA = h.callerFor(await h.principal(tenantA, { roleRef: 'counter_staff', scopeLocationId: outletA }));

  const account = await ownerA.credit.openAccount({
    idempotencyKey: uuidv7(),
    newCustomer: { code: 'BK-C1', name: 'Books Contractor' },
    termsDays: 30, feeRateBpPerMonth: 200, creditLimitMinor: '99999999999',
  });
  creditCustomerA = account.customerId;
  creditAccountA = account.accountId;
}, 300_000);

afterAll(async () => {
  await h?.close();
});

// ---------------------------------------------------------------------------
// The switch
// ---------------------------------------------------------------------------

describe('the purchase-tax switch', () => {
  it('is OFF until somebody turns it on', async () => {
    const s = await counterA.books.settings();
    expect(s.capturePurchaseTax).toBe(false);
    expect(s.changedAt).toBeNull();
  });

  it('counter staff cannot turn it on — books.settings.manage is Accounts\'', async () => {
    await expect(
      counterA.books.setPurchaseTaxCapture({ idempotencyKey: uuidv7(), enabled: true }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('Accounts turns it on and off, and every change is a new row, never an edit', async () => {
    const on = await accountsA.caller.books.setPurchaseTaxCapture({
      idempotencyKey: uuidv7(), enabled: true, reason: 'supplier invoices carry VAT',
    });
    expect(on.capturePurchaseTax).toBe(true);
    expect(on.changedBy).toBe(accountsA.identity.userId);

    // Setting it to what it already is writes nothing.
    await accountsA.caller.books.setPurchaseTaxCapture({ idempotencyKey: uuidv7(), enabled: true });

    const off = await accountsA.caller.books.setPurchaseTaxCapture({ idempotencyKey: uuidv7(), enabled: false });
    expect(off.capturePurchaseTax).toBe(false);
    const back = await accountsA.caller.books.setPurchaseTaxCapture({ idempotencyKey: uuidv7(), enabled: true });
    expect(back.capturePurchaseTax).toBe(true);

    const history = await h.db.withTenant(tenantA, async (tx) => {
      const r = await tx.query<{ v: boolean }>(
        `select capture_purchase_tax as v from app.books_setting order by created_at, id`);
      return r.rows.map((x) => x.v);
    });
    expect(history).toEqual([true, false, true]);
    expect((await counterA.books.settings()).capturePurchaseTax).toBe(true);
  });

  it('the history cannot be rewritten', async () => {
    await expect(
      h.db.withTenant(tenantA, (tx) => tx.query(`update app.books_setting set capture_purchase_tax = false`)),
    ).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Goods receipts
// ---------------------------------------------------------------------------

describe('a goods receipt reaches the books', () => {
  it('posts Dr Inventory, Dr Input tax / Cr GRNI — the deductible tax recoverable, the rest capitalised', async () => {
    const r = await ownerA.receiving.recordReceipt(receipt({
      taxes: [
        { taxCode: 'GH.VAT.STD', taxMinor: '37500' },
        { taxCode: 'GH.COVID', taxMinor: '2500' }, // not deductible: it is part of the cost
      ],
    }));
    expect(r.taxes).toEqual([
      { taxCode: 'GH.VAT.STD', taxMinor: '37500', inputDeductible: true },
      { taxCode: 'GH.COVID', taxMinor: '2500', inputDeductible: false },
    ]);
    const net = BigInt(r.lines[0]!.lineNetMinor);
    const stockValue = lineNetMinor(BigInt(r.lines[0]!.qtyStock), r.lines[0]!.qtyStockScale,
      BigInt(r.lines[0]!.stockUnitCostE4), 'half-up');

    const result = await sweepGoodsReceipts(h.db, {
      tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1,
    });
    expect(result.exceptions).toBe(0);
    expect(result.posted).toBeGreaterThanOrEqual(1);

    const { net: by, locations } = await linesFor(tenantA, 'goods_receipt', r.goodsReceiptId);
    expect(locations).toEqual([outletA]);
    expect(by.get('1300')).toBe(stockValue + 2_500n);
    expect(by.get('1500')).toBe(37_500n);
    expect(by.get('2150')).toBe(-(net + 40_000n));
    expect(by.get('5100') ?? 0n).toBe(net - stockValue);
    expect([...by.values()].reduce((a, b) => a + b, 0n)).toBe(0n);
  });

  it('a receipt with no tax posts at net — the switch is a form setting, not an accounting one', async () => {
    const r = await ownerA.receiving.recordReceipt(receipt({ supplierInvoiceRef: undefined }));
    await sweepGoodsReceipts(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    const { net: by } = await linesFor(tenantA, 'goods_receipt', r.goodsReceiptId);
    expect(by.has('1500')).toBe(false);
    expect(by.get('2150')).toBe(-BigInt(r.lines[0]!.lineNetMinor));
  });

  it('an unknown tax code is refused — the pack names the codes, not the caller', async () => {
    await expect(
      ownerA.receiving.recordReceipt(receipt({ taxes: [{ taxCode: 'XX.MADE.UP', taxMinor: '100' }] })),
    ).rejects.toMatchObject({ message: expect.stringMatching(/UNKNOWN_TAX_CODE|tax code/i) });
  });

  it('tax without the supplier\'s invoice number is refused by the contract', async () => {
    await expect(
      ownerA.receiving.recordReceipt(receipt({
        supplierInvoiceRef: undefined,
        taxes: [{ taxCode: 'GH.VAT.STD', taxMinor: '100' }],
      })),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('a second sweep posts nothing', async () => {
    const again = await sweepGoodsReceipts(h.db, {
      tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1,
    });
    expect(again.examined).toBe(0);
    expect(again.posted).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------

describe('expenses reach the books', () => {
  it('posts Dr Operating expenses / Cr the account it was paid from, at its outlet', async () => {
    const cash = await ownerA.expenses.record({
      idempotencyKey: uuidv7(), expenseDate: DAY, locationId: outletA,
      category: { name: 'Fuel' }, amount: '120.00', paidFrom: 'CASH',
    });
    const bank = await ownerA.expenses.record({
      idempotencyKey: uuidv7(), expenseDate: DAY, locationId: outletA,
      category: { name: 'Rent' }, amount: '1500.00', paidFrom: 'BANK',
    });
    await sweepExpenses(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });

    const c = await linesFor(tenantA, 'expense', cash.expenseId);
    expect(c.locations).toEqual([outletA]);
    expect(c.net.get('6600')).toBe(12_000n);
    expect(c.net.get('1000')).toBe(-12_000n);
    const b = await linesFor(tenantA, 'expense', bank.expenseId);
    expect(b.net.get('1200')).toBe(-150_000n);
  });

  it('a whole-business expense posts at the root location', async () => {
    const e = await ownerA.expenses.record({
      idempotencyKey: uuidv7(), expenseDate: DAY, locationId: null,
      category: { name: 'Audit fee' }, amount: '800.00', paidFrom: 'MOBILE_MONEY',
    });
    await sweepExpenses(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    const { net: by, locations } = await linesFor(tenantA, 'expense', e.expenseId);
    expect(locations).toEqual([rootA]);
    expect(by.get('1010')).toBe(-80_000n);
  });

  it('a void reverses the expense, and the two net to zero', async () => {
    const e = await ownerA.expenses.record({
      idempotencyKey: uuidv7(), expenseDate: DAY, locationId: outletA,
      category: { name: 'Fuel' }, amount: '45.00', paidFrom: 'CASH',
    });
    await sweepExpenses(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    const v = await ownerA.expenses.void({ idempotencyKey: uuidv7(), expenseId: e.expenseId, reason: 'typed twice' });
    await sweepExpenses(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });

    const orig = await linesFor(tenantA, 'expense', e.expenseId);
    const rev = (await linesFor(tenantA, 'expense_void', v.voidId)).net;
    expect(rev.get('6600')).toBe(-(orig.net.get('6600') ?? 0n));
    expect(rev.get('1000')).toBe(-(orig.net.get('1000') ?? 0n));
  });

  it('paid from OTHER opens an exception instead of guessing an account', async () => {
    const e = await ownerA.expenses.record({
      idempotencyKey: uuidv7(), expenseDate: DAY, locationId: outletA,
      category: { name: 'Sundry' }, amount: '10.00', paidFrom: 'OTHER',
    });
    const r = await sweepExpenses(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    expect(r.exceptions).toBeGreaterThanOrEqual(1);
    expect((await linesFor(tenantA, 'expense', e.expenseId)).net.size).toBe(0);
    expect((await openExceptions(tenantA, 'expense', e.expenseId)).join(' ')).toMatch(/OTHER/);
  });
});

// ---------------------------------------------------------------------------
// Write-offs
// ---------------------------------------------------------------------------

describe('a credit write-off reaches the books', () => {
  async function creditSale(): Promise<string> {
    saleSeq += 1;
    const s = await ownerA.sales.createSale(await h.legacySale({
      idempotencyKey: uuidv7(), locationId: outletA, priceListCode: 'WHOLESALE',
      receiptNo: `BK-${String(saleSeq).padStart(5, '0')}`, businessDate: DAY,
      tender: 'CREDIT', customerId: creditCustomerA,
      lines: [{ productId: productA, qty: '2' }],
    }));
    const saleId = (s as { saleId: string }).saleId;
    return h.db.withTenant(tenantA, async (tx) => {
      const r = await tx.query<{ id: string }>(
        `select id from app.credit_entry where source_kind = 'SALE' and source_id = $1 and kind = 'CHARGE'`,
        [saleId],
      );
      return r.rows[0]!.id;
    });
  }

  it('posts Dr Bad debts / Cr AR at the outlet whose sale raised the charge', async () => {
    const chargeId = await creditSale();
    await ownerA.credit.recordEntry({
      idempotencyKey: uuidv7(), accountId: creditAccountA, kind: 'WRITE_OFF',
      amountMinor: '-5000', businessDate: DAY, appliesToId: chargeId,
    });
    await sweepWriteOffs(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    const wo = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query<{ id: string }>(
        `select id from app.credit_entry where kind = 'WRITE_OFF' and applies_to_id = $1`, [chargeId])).rows[0]!.id);
    const { net: by, locations } = await linesFor(tenantA, 'credit_write_off', wo);
    expect(locations).toEqual([outletA]);
    expect(by.get('6150')).toBe(5_000n);
    expect(by.get('1400')).toBe(-5_000n);
  });

  it('a write-off not applied to a sale\'s charge opens an exception — it cannot place the receivable', async () => {
    await ownerA.credit.recordEntry({
      idempotencyKey: uuidv7(), accountId: creditAccountA, kind: 'WRITE_OFF',
      amountMinor: '-700', businessDate: DAY,
    });
    const r = await sweepWriteOffs(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    expect(r.exceptions).toBe(1);
    expect(r.posted).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Payroll — the bureau's figures, recorded, never computed (§2.4)
// ---------------------------------------------------------------------------

describe('a returned pay period reaches the books', () => {
  it('posts once, and the period moves to posted with its journal entry', async () => {
    const periodId = uuidv7();
    await h.db.withTenant(tenantA, async (tx) => {
      const writeId = uuidv7();
      await tx.query(
        `insert into app.write_log (tenant_id, id, origin, hlc, op, schema_version, request_hash)
         values ($1,$2,'SERVER',$3,'test.employee',1,decode('00','hex'))`,
        [tenantA, writeId, h.deps.clock.next()],
      );
      const employeeId = uuidv7();
      await tx.query(
        `insert into app.employee (tenant_id, id, write_id, hlc, staff_ref, display_name, location_id, started_on)
         values ($1,$2,$3,$4,'EMP-BK1','EMP-BK1',$5,'2026-08-01')`,
        [tenantA, employeeId, writeId, h.deps.clock.next(), outletA],
      );
      await tx.query(
        `insert into app.pay_period (tenant_id, id, code, starts_on, ends_on)
         values ($1,$2,'BK-2026-08','2026-08-01','2026-08-31')`, [tenantA, periodId]);
      await tx.query(
        `insert into app.payroll_entry
           (tenant_id, pay_period_id, employee_id, location_id, hours_worked_scaled,
            base_pay_minor, overtime_minor, commission_minor, allowances_minor, gross_pay_minor)
         values ($1,$2,$3,$4,16000,150000,20000,0,10000,180000)`,
        [tenantA, periodId, employeeId, outletA],
      );
      const importId = uuidv7();
      await tx.query(
        `insert into app.payroll_bureau_import
           (tenant_id, id, pay_period_id, bureau_ref, file_name, file_digest, imported_by,
            stated_gross_minor, stated_employee_tax_minor, stated_employee_social_minor,
            stated_other_minor, stated_employer_social_minor, stated_net_minor)
         values ($1,$2,$3,'B','f.csv','d',$4,180000,18000,9000,0,22500,153000)`,
        [tenantA, importId, periodId, accountsA.identity.userId],
      );
      await tx.query(
        `update app.payroll_entry
            set bureau_import_id = $2, bureau_employee_tax_minor = 18000,
                bureau_employee_social_minor = 9000, bureau_other_deductions_minor = 0,
                bureau_employer_social_minor = 22500, bureau_net_pay_minor = 153000
          where pay_period_id = $1`,
        [periodId, importId],
      );
      await tx.query(
        `update app.pay_period set status = 'exported', exported_at = transaction_timestamp() where id = $1`,
        [periodId]);
      await tx.query(
        `update app.pay_period set status = 'returned', returned_at = transaction_timestamp() where id = $1`,
        [periodId]);
    });

    const first = await sweepPayroll(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    expect(first.posted).toBe(1);
    expect(first.exceptions).toBe(0);
    const period = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query<{ status: string; je: string | null }>(
        `select status, journal_entry_id as je from app.pay_period where id = $1`, [periodId])).rows[0]!);
    expect(period.status).toBe('posted');
    expect(period.je).not.toBeNull();

    const { net: by } = await linesFor(tenantA, 'payroll', periodId);
    expect(by.get('2350')).toBe(-153_000n); // net pay owed, as the bureau stated it
    expect(by.get('2330')).toBe(-22_500n); // employer social, as the bureau stated it
    expect([...by.values()].reduce((a, b) => a + b, 0n)).toBe(0n);

    const again = await sweepPayroll(h.db, { tenantId: tenantA, postedBy: accountsA.identity.userId, postingRuleVersion: 1 });
    expect(again.examined).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Tenant isolation (§2.7 category 3)
// ---------------------------------------------------------------------------

describe('a second tenant\'s books are invisible', () => {
  let bReceiptId: string;

  beforeAll(async () => {
    const r = await ownerB.receiving.recordReceipt({
      idempotencyKey: uuidv7(), supplierId: supplierB, locationId: outletB, businessDate: DAY,
      supplierInvoiceRef: 'B-INV-1',
      lines: [{ lineNo: 1, productId: productB, uomId: uomB, qtyReceived: '3', qtyStock: '3', unitCostE4: '250000000' }],
      taxes: [{ taxCode: 'GH.VAT.STD', taxMinor: '999' }],
    } as Parameters<Caller['receiving']['recordReceipt']>[0]);
    bReceiptId = r.goodsReceiptId;
    await ownerB.expenses.record({
      idempotencyKey: uuidv7(), expenseDate: DAY, locationId: outletB,
      category: { name: 'B only' }, amount: '9.99', paidFrom: 'CASH',
    });
  });

  it('[isolation:books.settings] A reads exactly its own switch; B\'s rows, reasons and authors are nowhere', async () => {
    // B turns its switch on and then off, under a marker reason.
    const rootB = await h.rootLocation(tenantB);
    const accountsB = h.callerFor(await h.principal(tenantB, { roleRef: 'accounts', scopeLocationId: rootB }));
    await accountsB.books.setPurchaseTaxCapture({ idempotencyKey: uuidv7(), enabled: true, reason: 'B-MARKER-ON' });
    const bNow = await accountsB.books.setPurchaseTaxCapture({ idempotencyKey: uuidv7(), enabled: false, reason: 'B-MARKER-OFF' });

    // 1. B really holds rows — read with an explicit tenant predicate, not RLS.
    const bRows = await h.db.withTenant(tenantB, async (tx) =>
      (await tx.query<{ n: string }>(
        `select count(*)::text n from app.books_setting where tenant_id = $1`, [tenantB])).rows[0]!.n);
    expect(bRows).toBe('2');
    expect((await ownerB.books.settings()).reason).toBe('B-MARKER-OFF');

    // 2. A's answer is A's own: on, written by A's Accounts, no B marker.
    const a = await counterA.books.settings();
    expect(a.capturePurchaseTax).toBe(true);
    expect(a.changedBy).toBe(accountsA.identity.userId);
    expect(a.changedBy).not.toBe(bNow.changedBy);
    expect(JSON.stringify(a)).not.toMatch(/B-MARKER/);
  });

  it('B\'s receipt tax lines and settings rows are not readable as A', async () => {
    const seen = await h.db.withTenant(tenantA, async (tx) => {
      const t = await tx.query<{ n: string }>(
        `select count(*)::text n from app.goods_receipt_tax_line where goods_receipt_id = $1`, [bReceiptId]);
      const all = await tx.query<{ n: string }>(
        `select count(*)::text n from app.goods_receipt_tax_line where tenant_id = $1`, [tenantB]);
      const s = await tx.query<{ n: string }>(
        `select count(*)::text n from app.books_setting where tenant_id = $1`, [tenantB]);
      return [t.rows[0]!.n, all.rows[0]!.n, s.rows[0]!.n];
    });
    expect(seen).toEqual(['0', '0', '0']);
  });

  it('sweeping A never posts B\'s documents', async () => {
    const r = await sweepAll(tenantA, accountsA.identity.userId);
    expect(r.receipts!.examined).toBe(0);
    const bJournal = await h.db.withTenant(tenantB, async (tx) =>
      (await tx.query<{ n: string }>(`select count(*)::text n from app.journal_entry`)).rows[0]!.n);
    expect(bJournal).toBe('0');
  });
});
