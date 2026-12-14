/**
 * BOOKS, GROUP C (0042) — documents only a person can supply, recorded
 * through their REAL routes and posted straight away, asserted account by
 * account against the DRAFT dev chart (seedDevLedger):
 *
 *   1200 Bank · 1300 Inventory · 1310 Write-down (contra) · 1500 Input tax
 *   1590 Fixed assets at cost · 1600 Accumulated depreciation · 1900 Clearing
 *   2100 AP · 2160 Accrued landed costs · 2170 Dividends payable
 *   2400 Corporate tax payable · 2500 Loan · 3000 Capital · 3900 RE
 *   4900 Disposal gain/loss · 6400 Depreciation · 6500 Interest
 *   6900 Corporate tax · 6930 Write-downs
 *
 * Money-touching (CLAUDE.md §2.7 category 1) and read paths (category 3):
 * every query carries a two-tenant isolation test at the bottom.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { balanceSheetAsAt, seedDevLedger, sweepGoodsReceipts, uuidv7 } from '@erp/db';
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

let ownerA: Caller;
let ownerB: Caller;
let accountsA: { identity: VerifiedIdentity; caller: Caller };
let accountsB: { identity: VerifiedIdentity; caller: Caller };
let counterA: Caller;

const DAY = '2026-08-20';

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

async function accountId(tenantId: string, code: string): Promise<string> {
  return h.db.withTenant(tenantId, async (tx) =>
    (await tx.query<{ id: string }>(`select id from app.gl_account where code = $1`, [code])).rows[0]!.id);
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

interface Side { tenantId: string; owner: Caller; accounts: Caller; postedBy: string; supplierId: string; locationId: string; productId: string; uomId: string }
const sideA = (): Side => ({ tenantId: tenantA, owner: ownerA, accounts: accountsA.caller, postedBy: accountsA.identity.userId, supplierId: supplierA, locationId: outletA, productId: productA, uomId: uomA });
const sideB = (): Side => ({ tenantId: tenantB, owner: ownerB, accounts: accountsB.caller, postedBy: accountsB.identity.userId, supplierId: supplierB, locationId: outletB, productId: productB, uomId: uomB });

/** A posted receipt of 10 at 25,000.0000 each, and its invoice. Returns the invoice. */
async function invoicedReceipt(s: Side, ref: string): Promise<{ invoiceId: string; totalMinor: bigint; receiptId: string }> {
  const r = await s.owner.receiving.recordReceipt({
    idempotencyKey: uuidv7(), supplierId: s.supplierId, locationId: s.locationId, businessDate: DAY,
    supplierInvoiceRef: `INV-${uuidv7().slice(-6)}`,
    lines: [{ lineNo: 1, productId: s.productId, uomId: s.uomId, qtyReceived: '10', qtyStock: '10', unitCostE4: '250000000' }],
  } as Parameters<Caller['receiving']['recordReceipt']>[0]);
  await sweepGoodsReceipts(h.db, { tenantId: s.tenantId, postedBy: s.postedBy, postingRuleVersion: 1 });
  const grni = -(await linesFor(s.tenantId, 'goods_receipt', r.goodsReceiptId)).net.get('2150')!;
  const inv = await s.accounts.books.recordSupplierInvoice({
    idempotencyKey: uuidv7(), supplierId: s.supplierId, invoiceRef: ref, invoiceDate: '2026-08-22',
    totalMinor: grni.toString(), receiptIds: [r.goodsReceiptId], locationId: s.locationId,
  });
  expect(inv.posting).toMatchObject({ status: 'posted' });
  return { invoiceId: inv.invoiceId, totalMinor: grni, receiptId: r.goodsReceiptId };
}

async function returnToSupplier(s: Side, qty: string): Promise<string> {
  const key = uuidv7();
  await s.owner.inventory.recordMovement({
    idempotencyKey: key, locationId: s.locationId, productId: s.productId, qtyDelta: qty,
    sourceKind: 'RETURN_TO_SUPPLIER', reasonCode: 'DAMAGE', businessDate: '2026-08-25',
  });
  return h.db.withTenant(s.tenantId, async (tx) =>
    (await tx.query<{ id: string }>(
      `select id from app.stock_movement where write_id = $1`, [key])).rows[0]!.id);
}

async function assetClass(s: Side, code: string): Promise<string> {
  const c = await s.accounts.books.createAssetClass({
    idempotencyKey: uuidv7(), code, name: `${code} class`,
    costAccountId: await accountId(s.tenantId, '1590'),
    accumulatedAccountId: await accountId(s.tenantId, '1600'),
    expenseAccountId: await accountId(s.tenantId, '6400'),
    usefulLifeMonths: 60,
  });
  return c.classId;
}

// ---------------------------------------------------------------------------

beforeAll(async () => {
  h = await createApiHarness();
  tenantA = await h.provisionTenant('books-gca');
  tenantB = await h.provisionTenant('books-gcb');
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

  ownerA = h.callerFor(await h.identityFor(tenantA, { locs: [rootA, outletA] }));
  ownerB = h.callerFor(await h.identityFor(tenantB, { locs: [rootB, outletB] }));
  const ia = await h.principal(tenantA, { roleRef: 'accounts', scopeLocationId: rootA });
  accountsA = { identity: ia, caller: h.callerFor(ia) };
  const ib = await h.principal(tenantB, { roleRef: 'accounts', scopeLocationId: rootB });
  accountsB = { identity: ib, caller: h.callerFor(ib) };
  counterA = h.callerFor(await h.principal(tenantA, { roleRef: 'counter_staff', scopeLocationId: outletA }));
}, 300_000);

afterAll(async () => {
  await h?.close();
});

// ---------------------------------------------------------------------------
// Supplier payments
// ---------------------------------------------------------------------------

describe('supplier payments', () => {
  it('pays an invoice where it was raised, from the bank where the money left; the invoice then shows what is left', async () => {
    const inv = await invoicedReceipt(sideA(), 'GC-PAY-1');
    const draft = await accountsA.caller.books.supplierPaymentDraft({ supplierId: supplierA });
    expect(draft.invoices.find((i) => i.id === inv.invoiceId)).toMatchObject({ outstandingMinor: inv.totalMinor.toString() });
    expect(draft.suppliers.map((s) => s.id)).toContain(supplierA);

    const part = inv.totalMinor / 4n;
    const p = await accountsA.caller.books.recordSupplierPayment({
      idempotencyKey: uuidv7(), supplierId: supplierA, paidOn: '2026-09-01', paidFrom: 'BANK', reference: 'TRF-1',
      locationId: rootA, allocations: [{ invoiceId: inv.invoiceId, amountMinor: part.toString() }],
    });
    expect(p).toMatchObject({ amountMinor: part.toString(), posting: { status: 'posted' } });
    const j = await linesFor(tenantA, 'supplier_payment', p.paymentId);
    expect(j.at('2100', outletA)).toBe(part);
    expect(j.at('1200', rootA)).toBe(-part);
    expect(j.total).toBe(0n);
    const after = await accountsA.caller.books.supplierPaymentDraft({ supplierId: supplierA });
    expect(after.invoices.find((i) => i.id === inv.invoiceId)).toMatchObject({ outstandingMinor: (inv.totalMinor - part).toString() });
  });

  it('refuses to pay more than an invoice owes, and another supplier\'s invoice', async () => {
    const inv = await invoicedReceipt(sideA(), 'GC-PAY-2');
    await expect(accountsA.caller.books.recordSupplierPayment({
      idempotencyKey: uuidv7(), supplierId: supplierA, paidOn: '2026-09-01', paidFrom: 'BANK', reference: 'TRF-2',
      locationId: rootA, allocations: [{ invoiceId: inv.invoiceId, amountMinor: (inv.totalMinor + 1n).toString() }],
    })).rejects.toThrow(/PAYS_MORE_THAN_OWED/);
    const other = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query<{ id: string }>(`select id from app.supplier where id <> $1 order by id limit 1`, [supplierA])).rows[0]!.id);
    await expect(accountsA.caller.books.recordSupplierPayment({
      idempotencyKey: uuidv7(), supplierId: other, paidOn: '2026-09-01', paidFrom: 'BANK', reference: 'TRF-3',
      locationId: rootA, allocations: [{ invoiceId: inv.invoiceId, amountMinor: '1' }],
    })).rejects.toThrow(/NOT_THIS_SUPPLIER/);
  });

  it('a retry with the same key records one payment', async () => {
    const inv = await invoicedReceipt(sideA(), 'GC-PAY-3');
    const input = {
      idempotencyKey: uuidv7(), supplierId: supplierA, paidOn: '2026-09-02', paidFrom: 'CASH' as const, reference: 'CSH-1',
      locationId: outletA, allocations: [{ invoiceId: inv.invoiceId, amountMinor: '100' }],
    };
    const one = await accountsA.caller.books.recordSupplierPayment(input);
    const two = await accountsA.caller.books.recordSupplierPayment(input);
    expect(two.paymentId).toBe(one.paymentId);
    const n = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query(`select 1 from app.supplier_payment where id = $1`, [one.paymentId])).rows.length);
    expect(n).toBe(1);
  });

  it('counter staff cannot pay suppliers', async () => {
    await expect(counterA.books.supplierPaymentDraft({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

// ---------------------------------------------------------------------------
// Debit notes
// ---------------------------------------------------------------------------

describe('debit notes', () => {
  it('credits returned stock against an open invoice; inventory leaves at the note\'s net before costing is confirmed', async () => {
    const inv = await invoicedReceipt(sideA(), 'GC-RET-1');
    const movementId = await returnToSupplier(sideA(), '-2');
    const draft = await accountsA.caller.books.purchaseReturnDraft({ supplierId: supplierA });
    expect(draft.returns.map((r) => r.movementId)).toContain(movementId);
    expect(draft.invoices.map((i) => i.id)).toContain(inv.invoiceId);

    const r = await accountsA.caller.books.recordPurchaseReturn({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceId: inv.invoiceId, movementIds: [movementId],
      noteRef: 'DN-1', returnDate: '2026-08-26', totalMinor: '50000', locationId: outletA,
    });
    expect(r.posting).toMatchObject({ status: 'posted' });
    const j = await linesFor(tenantA, 'purchase_return', r.returnId);
    expect(j.at('2100', outletA)).toBe(50_000n);
    expect(j.at('1300', outletA)).toBe(-50_000n);
    expect(j.total).toBe(0n);

    // The movement is credited once; the invoice's outstanding fell by the note.
    const again = await accountsA.caller.books.purchaseReturnDraft({ supplierId: supplierA });
    expect(again.returns.map((x) => x.movementId)).not.toContain(movementId);
    expect(again.invoices.find((i) => i.id === inv.invoiceId)!.outstandingMinor).toBe((inv.totalMinor - 50_000n).toString());
  });

  it('refuses a note larger than the invoice still owes, a movement already credited, and a reused note number', async () => {
    const inv = await invoicedReceipt(sideA(), 'GC-RET-2');
    const m1 = await returnToSupplier(sideA(), '-1');
    await expect(accountsA.caller.books.recordPurchaseReturn({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceId: inv.invoiceId, movementIds: [m1],
      noteRef: 'DN-2', returnDate: '2026-08-26', totalMinor: (inv.totalMinor + 1n).toString(), locationId: outletA,
    })).rejects.toThrow(/NOTE_EXCEEDS_INVOICE/);
    await accountsA.caller.books.recordPurchaseReturn({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceId: inv.invoiceId, movementIds: [m1],
      noteRef: 'DN-2', returnDate: '2026-08-26', totalMinor: '100', locationId: outletA,
    });
    await expect(accountsA.caller.books.recordPurchaseReturn({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceId: inv.invoiceId, movementIds: [m1],
      noteRef: 'DN-3', returnDate: '2026-08-26', totalMinor: '100', locationId: outletA,
    })).rejects.toThrow(/RETURN_UNAVAILABLE/);
    const m2 = await returnToSupplier(sideA(), '-1');
    await expect(accountsA.caller.books.recordPurchaseReturn({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceId: inv.invoiceId, movementIds: [m2],
      noteRef: 'dn-2', returnDate: '2026-08-26', totalMinor: '100', locationId: outletA,
    })).rejects.toThrow(/NOTE_ALREADY_RECORDED/);
  });
});

// ---------------------------------------------------------------------------
// The asset register
// ---------------------------------------------------------------------------

describe('the asset register', () => {
  let classId: string;
  let vanId: string;

  it('a class is an accounting policy: Accounts with policy rights sets it; a control account is refused', async () => {
    await expect(accountsA.caller.books.createAssetClass({
      idempotencyKey: uuidv7(), code: 'BAD', name: 'Bad', costAccountId: await accountId(tenantA, '1200'),
      accumulatedAccountId: await accountId(tenantA, '1600'), expenseAccountId: await accountId(tenantA, '6400'),
      usefulLifeMonths: 12,
    })).rejects.toThrow(/CONTROL_ACCOUNT/);
    await expect(accountsA.caller.books.createAssetClass({
      idempotencyKey: uuidv7(), code: 'BAD2', name: 'Bad', costAccountId: await accountId(tenantA, '1590'),
      accumulatedAccountId: await accountId(tenantA, '1600'), expenseAccountId: await accountId(tenantA, '2500'),
      usefulLifeMonths: 12,
    })).rejects.toThrow(/WRONG_ACCOUNT_TYPE/);
    classId = await assetClass(sideA(), 'VEH');
    await expect(counterA.books.createAssetClass({
      idempotencyKey: uuidv7(), code: 'X', name: 'X', costAccountId: uuidv7(), accumulatedAccountId: uuidv7(),
      expenseAccountId: uuidv7(), usefulLifeMonths: 12,
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('an asset bought posts its cost where it sits and the money where it left', async () => {
    const a = await accountsA.caller.books.recordFixedAsset({
      idempotencyKey: uuidv7(), classId, tag: 'VAN-01', name: 'Delivery van', locationId: outletA,
      acquiredOn: '2026-08-15', costMinor: '12000000', acquiredVia: 'BANK', payingLocationId: rootA, reference: 'PO-VAN',
    });
    vanId = a.assetId;
    expect(a).toMatchObject({ usefulLifeMonths: 60, posting: { status: 'posted' } });
    const j = await linesFor(tenantA, 'fixed_asset', a.assetId);
    expect(j.at('1590', outletA)).toBe(12_000_000n);
    expect(j.at('1200', rootA)).toBe(-12_000_000n);
  });

  it('an asset on the opening position posts nothing, and its earlier depreciation is not charged again', async () => {
    const a = await accountsA.caller.books.recordFixedAsset({
      idempotencyKey: uuidv7(), classId, tag: 'TRK-OLD', name: 'Old truck', locationId: outletA,
      acquiredOn: '2024-08-01', costMinor: '6000000', acquiredVia: 'OPENING', openingAccumulatedMinor: '2500000',
      usefulLifeMonths: 60,
    });
    expect(a.posting).toBeNull();
    // Straight line through Sep 2026: 25 months × 100,000 = 2,500,000 — exactly what it arrived with.
    const p = await accountsA.caller.books.depreciationPreview({ throughDate: '2026-09-30' });
    const line = p.lines.find((l) => l.assetId === a.assetId);
    expect(line).toBeUndefined();
    const oct = await accountsA.caller.books.depreciationPreview({ throughDate: '2026-10-31' });
    expect(oct.lines.find((l) => l.assetId === a.assetId)!.amountMinor).toBe('100000');
  });

  it('a run charges the straight line to date, refuses a figure that moved, and is never run twice for a month', async () => {
    const preview = await accountsA.caller.books.depreciationPreview({ throughDate: '2026-09-30' });
    // The van: available 15 Aug, so September is its first month: 12,000,000 / 60.
    expect(preview.lines.find((l) => l.assetId === vanId)!.amountMinor).toBe('200000');
    await expect(accountsA.caller.books.runDepreciation({
      idempotencyKey: uuidv7(), throughDate: '2026-09-30', expectedTotalMinor: '1',
    })).rejects.toThrow(/LEDGER_MOVED/);
    await expect(accountsA.caller.books.runDepreciation({
      idempotencyKey: uuidv7(), throughDate: '2026-09-15', expectedTotalMinor: preview.totalMinor,
    })).rejects.toThrow(/NOT_A_MONTH_END/);
    const run = await accountsA.caller.books.runDepreciation({
      idempotencyKey: uuidv7(), throughDate: '2026-09-30', expectedTotalMinor: preview.totalMinor,
    });
    expect(run.posting).toMatchObject({ status: 'posted' });
    const j = await linesFor(tenantA, 'depreciation_run', run.runId);
    expect(j.at('6400', outletA)).toBe(BigInt(preview.totalMinor));
    expect(j.at('1600', outletA)).toBe(-BigInt(preview.totalMinor));
    await expect(accountsA.caller.books.runDepreciation({
      idempotencyKey: uuidv7(), throughDate: '2026-09-30', expectedTotalMinor: preview.totalMinor,
    })).rejects.toThrow(/DEPRECIATION_NOT_LATER/);
    const reg = await accountsA.caller.books.assetRegister();
    expect(reg.assets.find((a) => a.id === vanId)).toMatchObject({ accumulatedMinor: '200000', carryingMinor: '11800000', posting: 'posted' });
    expect(reg.lastRunThrough).toBe('2026-09-30');
  });

  it('a disposal takes the asset off at cost and accumulated depreciation, and books the gain', async () => {
    await expect(accountsA.caller.books.disposeFixedAsset({
      idempotencyKey: uuidv7(), assetId: vanId, disposedOn: '2026-09-20', proceedsMinor: '0',
    })).rejects.toThrow(/DISPOSAL_BEFORE_LAST_RUN/);
    const d = await accountsA.caller.books.disposeFixedAsset({
      idempotencyKey: uuidv7(), assetId: vanId, disposedOn: '2026-10-10', proceedsMinor: '12000000',
      receivedInto: 'BANK', receivingLocationId: rootA,
    });
    expect(d).toMatchObject({ carryingMinor: '11800000', gainMinor: '200000', posting: { status: 'posted' } });
    const j = await linesFor(tenantA, 'fixed_asset_disposal', d.disposalId);
    expect(j.at('1590', outletA)).toBe(-12_000_000n);
    expect(j.at('1600', outletA)).toBe(200_000n);
    expect(j.at('4900', outletA)).toBe(-200_000n);
    expect(j.at('1200', rootA)).toBe(12_000_000n);
    expect(j.total).toBe(0n);
    await expect(accountsA.caller.books.disposeFixedAsset({
      idempotencyKey: uuidv7(), assetId: vanId, disposedOn: '2026-10-11', proceedsMinor: '0',
    })).rejects.toThrow(/ALREADY_DISPOSED/);
    // A disposed asset is never charged again.
    const nov = await accountsA.caller.books.depreciationPreview({ throughDate: '2026-11-30' });
    expect(nov.lines.find((l) => l.assetId === vanId)).toBeUndefined();
  });

  it('the register is append-only', async () => {
    await expect(h.db.withTenant(tenantA, (tx) => tx.query(`update app.fixed_asset set name = 'x'`))).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Loans
// ---------------------------------------------------------------------------

describe('loans', () => {
  let loanId: string;

  it('a loan received posts to the loan account; its schedule must repay what was borrowed', async () => {
    await expect(accountsA.caller.books.recordLoan({
      idempotencyKey: uuidv7(), lender: 'Bono Rural Bank', reference: 'LN-BAD', principalMinor: '1000000',
      receivedOn: '2026-09-01', receivedInto: 'BANK', locationId: rootA,
      schedule: [{ dueOn: '2026-10-01', principalMinor: '999999', interestMinor: '0' }],
    })).rejects.toThrow(/SCHEDULE_DISAGREES/);
    const schedule = Array.from({ length: 24 }, (_, i) => {
      const m = 9 + i; // Oct 2026 onwards
      const y = 2026 + Math.floor(m / 12);
      return { dueOn: `${String(y)}-${String((m % 12) + 1).padStart(2, '0')}-01`, principalMinor: '100000', interestMinor: '15000' };
    });
    const l = await accountsA.caller.books.recordLoan({
      idempotencyKey: uuidv7(), lender: 'Bono Rural Bank', reference: 'LN-1', principalMinor: '2400000',
      receivedOn: '2026-09-01', receivedInto: 'BANK', locationId: rootA, schedule,
    });
    loanId = l.loanId;
    expect(l.posting).toMatchObject({ status: 'posted' });
    const j = await linesFor(tenantA, 'loan', l.loanId);
    expect(j.at('2500', rootA)).toBe(-2_400_000n);
    expect(j.at('1200', rootA)).toBe(2_400_000n);
  });

  it('a repayment splits principal and interest by the lender\'s statement, and cannot repay more than is owed', async () => {
    const r = await accountsA.caller.books.recordLoanRepayment({
      idempotencyKey: uuidv7(), loanId, paidOn: '2026-10-01', principalMinor: '100000', interestMinor: '15000',
      paidFrom: 'BANK', reference: 'DD-1', locationId: rootA,
    });
    expect(r).toMatchObject({ outstandingMinor: '2300000', totalMinor: '115000', posting: { status: 'posted' } });
    const j = await linesFor(tenantA, 'loan_repayment', r.repaymentId);
    expect(j.at('2500', rootA)).toBe(100_000n);
    expect(j.at('6500', rootA)).toBe(15_000n);
    expect(j.at('1200', rootA)).toBe(-115_000n);
    await expect(accountsA.caller.books.recordLoanRepayment({
      idempotencyKey: uuidv7(), loanId, paidOn: '2026-10-02', principalMinor: '2300001', interestMinor: '0',
      paidFrom: 'BANK', reference: 'DD-X', locationId: rootA,
    })).rejects.toThrow(/REPAYS_MORE_THAN_OWED/);
    const view = await accountsA.caller.books.loans();
    expect(view.loans.find((x) => x.id === loanId)).toMatchObject({ outstandingMinor: '2300000', repaidPrincipalMinor: '100000', interestPaidMinor: '15000' });
  });

  it('the balance sheet shows the next twelve months\' principal as current, and still balances', async () => {
    const bs = await h.db.withTenant(tenantA, (tx) => balanceSheetAsAt(tx, { asAt: '2026-10-31' }));
    // Due by 31 Oct 2027: Oct 2026 … Oct 2027 = 13 instalments, one repaid → 1,200,000.
    const current = bs.lines.find((l) => l.kind === 'loan_current_portion');
    expect(current?.amountMinor).toBe(1_200_000n);
    expect(bs.reclassifications.some((r) => r.kind === 'loan_current_portion')).toBe(true);
    expect(bs.balanced).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Equity
// ---------------------------------------------------------------------------

describe('equity', () => {
  it('capital introduced, a dividend declared and then paid', async () => {
    const cap = await accountsA.caller.books.recordEquityEvent({
      idempotencyKey: uuidv7(), kind: 'CAPITAL_INTRODUCED', occurredOn: '2026-09-05', amountMinor: '5000000',
      paidFrom: 'BANK', reference: 'SH-1', locationId: rootA,
    });
    expect((await linesFor(tenantA, 'equity_event', cap.eventId)).at('3000', rootA)).toBe(-5_000_000n);
    await expect(accountsA.caller.books.recordEquityEvent({
      idempotencyKey: uuidv7(), kind: 'DIVIDEND_PAID', occurredOn: '2026-09-06', amountMinor: '1',
      paidFrom: 'BANK', reference: 'DIV-X', locationId: rootA,
    })).rejects.toThrow(/NO_DIVIDEND_OWED/);
    const dec = await accountsA.caller.books.recordEquityEvent({
      idempotencyKey: uuidv7(), kind: 'DIVIDEND_DECLARED', occurredOn: '2026-09-10', amountMinor: '300000',
      reference: 'BR-7', locationId: rootA,
    });
    const dj = await linesFor(tenantA, 'equity_event', dec.eventId);
    expect(dj.at('3900', rootA)).toBe(300_000n);
    expect(dj.at('2170', rootA)).toBe(-300_000n);
    const paid = await accountsA.caller.books.recordEquityEvent({
      idempotencyKey: uuidv7(), kind: 'DIVIDEND_PAID', occurredOn: '2026-09-20', amountMinor: '300000',
      paidFrom: 'BANK', reference: 'DIV-1', locationId: rootA,
    });
    expect((await linesFor(tenantA, 'equity_event', paid.eventId)).at('2170', rootA)).toBe(300_000n);
    const view = await accountsA.caller.books.equityEvents();
    expect(view.dividendsOwedMinor).toBe('0');
    expect(view.events.filter((e) => e.posting === 'posted').length).toBeGreaterThanOrEqual(3);
  });

  it('a declaration names no account the money moved from', async () => {
    await expect(accountsA.caller.books.recordEquityEvent({
      idempotencyKey: uuidv7(), kind: 'DIVIDEND_DECLARED', occurredOn: '2026-09-10', amountMinor: '1',
      paidFrom: 'BANK', reference: 'BR-8', locationId: rootA,
    })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

// ---------------------------------------------------------------------------
// Manual journals
// ---------------------------------------------------------------------------

describe('manual journals', () => {
  it('posts balanced lines against named accounts, with a reason', async () => {
    const exp = await accountId(tenantA, '6100');
    const accrued = await accountId(tenantA, '2160');
    const j = await accountsA.caller.books.postManualJournal({
      idempotencyKey: uuidv7(), journalDate: '2026-09-30', reference: 'JV-1', reason: 'Accrue September bank charges',
      lines: [
        { accountId: exp, locationId: rootA, debitMinor: '4500' },
        { accountId: accrued, locationId: rootA, creditMinor: '4500', memo: 'accrual' },
      ],
    });
    expect(j.posting).toMatchObject({ status: 'posted' });
    const l = await linesFor(tenantA, 'manual_journal', j.journalId);
    expect(l.at('6100', rootA)).toBe(4_500n);
    expect(l.at('2160', rootA)).toBe(-4_500n);
    const list = await accountsA.caller.books.manualJournals({});
    expect(list.journals.find((x) => x.id === j.journalId)).toMatchObject({ reason: 'Accrue September bank charges', posting: 'posted' });
  });

  it('refuses a control account, and lines that do not balance at each location', async () => {
    await expect(accountsA.caller.books.postManualJournal({
      idempotencyKey: uuidv7(), journalDate: '2026-09-30', reference: 'JV-2', reason: 'x',
      lines: [
        { accountId: await accountId(tenantA, '1200'), locationId: rootA, debitMinor: '1' },
        { accountId: await accountId(tenantA, '6100'), locationId: rootA, creditMinor: '1' },
      ],
    })).rejects.toThrow(/CONTROL_ACCOUNT/);
    await expect(accountsA.caller.books.postManualJournal({
      idempotencyKey: uuidv7(), journalDate: '2026-09-30', reference: 'JV-3', reason: 'x',
      lines: [
        { accountId: await accountId(tenantA, '6100'), locationId: rootA, debitMinor: '1' },
        { accountId: await accountId(tenantA, '2160'), locationId: outletA, creditMinor: '1' },
      ],
    })).rejects.toThrow(/JOURNAL_UNBALANCED/);
  });

  it('only the accountant\'s permission posts a journal', async () => {
    await expect(ownerA.books.manualJournals({})).resolves.toBeDefined(); // the owner holds every permission
    await expect(counterA.books.postManualJournal({
      idempotencyKey: uuidv7(), journalDate: '2026-09-30', reference: 'JV-4', reason: 'x',
      lines: [
        { accountId: uuidv7(), locationId: rootA, debitMinor: '1' },
        { accountId: uuidv7(), locationId: rootA, creditMinor: '1' },
      ],
    })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

// ---------------------------------------------------------------------------
// The accountant's figures
// ---------------------------------------------------------------------------

describe("the accountant's figures", () => {
  it('a write-down posts the change to the contra account, then the reversal when it falls', async () => {
    const state = await accountsA.caller.books.writeDownState({});
    const here = state.locations.find((l) => l.locationId === outletA)!;
    expect(BigInt(here.stockMinor)).toBeGreaterThan(0n);
    const w1 = await accountsA.caller.books.recordInventoryWriteDown({
      idempotencyKey: uuidv7(), asAt: '2026-09-30', locationId: outletA, requiredMinor: '40000', reason: 'Damp-damaged bags',
    });
    expect(w1).toMatchObject({ previousMinor: '0', deltaMinor: '40000', posting: { status: 'posted' } });
    expect((await linesFor(tenantA, 'inventory_write_down', w1.writeDownId)).at('1310', outletA)).toBe(-40_000n);
    const w2 = await accountsA.caller.books.recordInventoryWriteDown({
      idempotencyKey: uuidv7(), asAt: '2026-10-31', locationId: outletA, requiredMinor: '25000', reason: 'Some sold at cost',
    });
    expect(w2.deltaMinor).toBe('-15000');
    const j = await linesFor(tenantA, 'inventory_write_down', w2.writeDownId);
    expect(j.at('6930', outletA)).toBe(-15_000n);
    expect(j.at('1310', outletA)).toBe(15_000n);
    await expect(accountsA.caller.books.recordInventoryWriteDown({
      idempotencyKey: uuidv7(), asAt: '2026-11-30', locationId: outletA, requiredMinor: '25000', reason: 'same',
    })).rejects.toThrow(/WRITE_DOWN_UNCHANGED/);
    await expect(accountsA.caller.books.recordInventoryWriteDown({
      idempotencyKey: uuidv7(), asAt: '2026-11-30', locationId: outletA, requiredMinor: '999999999999', reason: 'too much',
    })).rejects.toThrow(/WRITE_DOWN_EXCEEDS_STOCK/);
  });

  it('income tax: the accountant\'s charge to date, posted as the change; payments clear it', async () => {
    const s0 = await accountsA.caller.books.incomeTaxState({ asAt: '2026-10-31' });
    expect(s0).toMatchObject({ fiscalYear: { code: 'FY27' }, chargeToDateMinor: '0' });
    const p1 = await accountsA.caller.books.recordIncomeTaxProvision({
      idempotencyKey: uuidv7(), asAt: '2026-10-31', chargeToDateMinor: '250000', basis: 'Q1 estimate from the management accounts',
    });
    expect(p1).toMatchObject({ fyCode: 'FY27', deltaMinor: '250000', posting: { status: 'posted' } });
    const j = await linesFor(tenantA, 'income_tax_provision', p1.provisionId);
    expect(j.at('6900', rootA)).toBe(250_000n);
    expect(j.at('2400', rootA)).toBe(-250_000n);
    const p2 = await accountsA.caller.books.recordIncomeTaxProvision({
      idempotencyKey: uuidv7(), asAt: '2026-11-30', chargeToDateMinor: '200000', basis: 'Revised',
    });
    expect(p2.deltaMinor).toBe('-50000');
    const pay = await accountsA.caller.books.recordIncomeTaxPayment({
      idempotencyKey: uuidv7(), fyCode: 'FY27', paidOn: '2026-12-01', amountMinor: '100000', paidFrom: 'BANK',
      reference: 'GRA-Q1', locationId: rootA,
    });
    expect((await linesFor(tenantA, 'income_tax_payment', pay.paymentId)).at('2400', rootA)).toBe(100_000n);
    const s1 = await accountsA.caller.books.incomeTaxState({ asAt: '2026-12-31' });
    expect(s1).toMatchObject({ chargeToDateMinor: '200000', paidMinor: '100000', lastAsAt: '2026-11-30' });
    await expect(accountsA.caller.books.recordIncomeTaxProvision({
      idempotencyKey: uuidv7(), asAt: '2026-11-15', chargeToDateMinor: '1', basis: 'late',
    })).rejects.toThrow(/PROVISION_NOT_LATER/);
  });

  it('counter staff cannot state either figure', async () => {
    await expect(counterA.books.writeDownState({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(counterA.books.incomeTaxState({ asAt: '2026-10-31' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

// ---------------------------------------------------------------------------
// Tenant isolation — every Group C read path (CLAUDE.md §2.7 category 3)
// ---------------------------------------------------------------------------

describe('tenant isolation', () => {
  let bInvoice: string;
  let bMovement: string;
  let bAsset: string;
  let bLoan: string;
  let bEvent: string;
  let bJournal: string;

  beforeAll(async () => {
    const inv = await invoicedReceipt(sideB(), 'GCB-1');
    bInvoice = inv.invoiceId;
    bMovement = await returnToSupplier(sideB(), '-1');
    const cls = await assetClass(sideB(), 'BVEH');
    bAsset = (await accountsB.caller.books.recordFixedAsset({
      idempotencyKey: uuidv7(), classId: cls, tag: 'B-VAN', name: 'B van', locationId: outletB,
      acquiredOn: '2026-08-15', costMinor: '600000', acquiredVia: 'CASH',
    })).assetId;
    bLoan = (await accountsB.caller.books.recordLoan({
      idempotencyKey: uuidv7(), lender: 'B Bank', reference: 'B-LN', principalMinor: '100000',
      receivedOn: '2026-09-01', receivedInto: 'BANK', locationId: rootB,
    })).loanId;
    bEvent = (await accountsB.caller.books.recordEquityEvent({
      idempotencyKey: uuidv7(), kind: 'CAPITAL_INTRODUCED', occurredOn: '2026-09-01', amountMinor: '1000',
      paidFrom: 'BANK', reference: 'B-SH', locationId: rootB,
    })).eventId;
    bJournal = (await accountsB.caller.books.postManualJournal({
      idempotencyKey: uuidv7(), journalDate: '2026-09-30', reference: 'B-JV', reason: 'B',
      lines: [
        { accountId: await accountId(tenantB, '6100'), locationId: rootB, debitMinor: '7' },
        { accountId: await accountId(tenantB, '2160'), locationId: rootB, creditMinor: '7' },
      ],
    })).journalId;
    await accountsB.caller.books.recordInventoryWriteDown({
      idempotencyKey: uuidv7(), asAt: '2026-09-30', locationId: outletB, requiredMinor: '10', reason: 'B',
    });
    await accountsB.caller.books.recordIncomeTaxProvision({
      idempotencyKey: uuidv7(), asAt: '2026-09-30', chargeToDateMinor: '987654', basis: 'B',
    });
  });

  it('[isolation:books.supplierPaymentDraft] B\'s invoices are invisible, and naming B\'s supplier answers as a nonexistent one', async () => {
    expect((await accountsB.caller.books.supplierPaymentDraft({ supplierId: supplierB })).invoices.map((i) => i.id)).toContain(bInvoice);
    const a = await accountsA.caller.books.supplierPaymentDraft({ supplierId: supplierA });
    expect(a.invoices.length).toBeGreaterThan(0);
    expect(a.invoices.map((i) => i.id)).not.toContain(bInvoice);
    expect(a.suppliers.map((s) => s.id)).not.toContain(supplierB);
    expect(await accountsA.caller.books.supplierPaymentDraft({ supplierId: supplierB }))
      .toEqual(await accountsA.caller.books.supplierPaymentDraft({ supplierId: uuidv7() }));
  });

  it('[isolation:books.purchaseReturnDraft] B\'s returned stock and invoices are invisible', async () => {
    expect((await accountsB.caller.books.purchaseReturnDraft({})).returns.map((r) => r.movementId)).toContain(bMovement);
    const a = await accountsA.caller.books.purchaseReturnDraft({ supplierId: supplierA });
    expect(a.returns.map((r) => r.movementId)).not.toContain(bMovement);
    expect(a.invoices.map((i) => i.id)).not.toContain(bInvoice);
    expect((await accountsA.caller.books.purchaseReturnDraft({ supplierId: supplierB })).invoices).toEqual([]);
  });

  it('[isolation:books.assetRegister] B\'s classes and assets are invisible', async () => {
    expect((await accountsB.caller.books.assetRegister()).assets.map((x) => x.id)).toContain(bAsset);
    const a = await accountsA.caller.books.assetRegister();
    expect(a.assets.length).toBeGreaterThan(0);
    expect(a.assets.map((x) => x.id)).not.toContain(bAsset);
    expect(a.classes.map((c) => c.code)).not.toContain('BVEH');
    const bAccounts = new Set((await accountsB.caller.books.assetRegister()).accounts.map((x) => x.id));
    expect(a.accounts.some((x) => bAccounts.has(x.id))).toBe(false);
  });

  it('[isolation:books.depreciationPreview] A\'s run charges none of B\'s assets', async () => {
    expect((await accountsB.caller.books.depreciationPreview({ throughDate: '2026-12-31' })).lines.map((l) => l.assetId)).toContain(bAsset);
    const a = await accountsA.caller.books.depreciationPreview({ throughDate: '2026-12-31' });
    expect(a.lines.length).toBeGreaterThan(0);
    expect(a.lines.map((l) => l.assetId)).not.toContain(bAsset);
  });

  it('[isolation:books.loans] B\'s loans are invisible', async () => {
    expect((await accountsB.caller.books.loans()).loans.map((l) => l.id)).toContain(bLoan);
    const a = await accountsA.caller.books.loans();
    expect(a.loans.length).toBeGreaterThan(0);
    expect(a.loans.map((l) => l.id)).not.toContain(bLoan);
  });

  it('[isolation:books.equityEvents] B\'s capital and dividends are invisible', async () => {
    expect((await accountsB.caller.books.equityEvents()).events.map((e) => e.id)).toContain(bEvent);
    const a = await accountsA.caller.books.equityEvents();
    expect(a.events.length).toBeGreaterThan(0);
    expect(a.events.map((e) => e.id)).not.toContain(bEvent);
  });

  it('[isolation:books.manualJournals] B\'s journals and accounts are invisible', async () => {
    const b = await accountsB.caller.books.manualJournals({});
    expect(b.journals.map((j) => j.id)).toContain(bJournal);
    const a = await accountsA.caller.books.manualJournals({});
    expect(a.journals.length).toBeGreaterThan(0);
    expect(a.journals.map((j) => j.id)).not.toContain(bJournal);
    const bAccounts = new Set(b.accounts.map((x) => x.id));
    expect(a.accounts.some((x) => bAccounts.has(x.id))).toBe(false);
  });

  it('[isolation:books.writeDownState] B\'s locations and figures are invisible', async () => {
    expect((await accountsB.caller.books.writeDownState({})).locations.map((l) => l.locationId)).toContain(outletB);
    const a = await accountsA.caller.books.writeDownState({});
    expect(a.locations.length).toBeGreaterThan(0);
    expect(a.locations.map((l) => l.locationId)).not.toContain(outletB);
    expect(a.locations.map((l) => l.locationId)).not.toContain(rootB);
  });

  it('[isolation:books.incomeTaxState] A\'s charge is A\'s alone', async () => {
    expect((await accountsB.caller.books.incomeTaxState({ asAt: '2026-09-30' })).chargeToDateMinor).toBe('987654');
    const a = await accountsA.caller.books.incomeTaxState({ asAt: '2026-09-30' });
    expect(a.chargeToDateMinor).not.toBe('987654');
    expect(a.rootLocationId).toBe(rootA);
  });

  it('B\'s documents never reach A\'s ledger', async () => {
    const leaked = await h.db.withTenant(tenantA, async (tx) =>
      (await tx.query(`select 1 from app.journal_entry where source_id = any($1::uuid[])`, [[bInvoice, bAsset, bLoan, bEvent, bJournal]])).rows.length);
    expect(leaked).toBe(0);
  });
});
