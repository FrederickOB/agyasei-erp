/**
 * DIRECT RECEIPTS AND LATE OPENING COUNTS (0045), through the real routes and
 * sweeps, against the DRAFT dev chart (seedDevLedger):
 *
 *   1300 Inventory · 1900 Inter-location clearing · 2100 Trade payables
 *   2150 Goods received not invoiced · 3900 Retained earnings · 5100 PPV
 *
 *   · A RECEIPT recorded straight on the stock ledger posts Dr Inventory /
 *     Cr GRNI, and a supplier invoice clears it like a goods receipt.
 *   · An OPENING count the opening position did not include posts
 *     Dr Inventory / Cr Retained earnings — a correction to the opening.
 *   · A stated cost posts at once; an uncosted one waits for the costing
 *     method (Q16) and then posts at the average.
 *
 * Money-touching (CLAUDE.md §2.7 category 1) and read paths (category 3).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  directReceipts,
  seedDevLedger,
  sweepDirectReceipts,
  sweepLateOpeningCounts,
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
let productB: string;
let supplierA: string;
let ownerA: Caller;
let ownerB: Caller;
let accountsA: { identity: VerifiedIdentity; caller: Caller };
let accountsB: { identity: VerifiedIdentity; caller: Caller };

const AS_AT = '2026-08-01';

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

async function entryDate(tenantId: string, sourceId: string): Promise<string | undefined> {
  return h.db.withTenant(tenantId, async (tx) => (await tx.query<{ d: string }>(
    `select document_date::text as d from app.journal_entry where source_id = $1 and status = 'posted'`, [sourceId])).rows[0]?.d);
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

async function move(
  owner: Caller, tenantId: string, locationId: string, productId: string, units: bigint,
  sourceKind: 'OPENING' | 'RECEIPT', businessDate: string, unitCostE4?: bigint,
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

const opts = (tenantId: string, postedBy: string) => ({ tenantId, postedBy, postingRuleVersion: 1 });

beforeAll(async () => {
  h = await createApiHarness();
  tenantA = await h.provisionTenant('books-dra');
  tenantB = await h.provisionTenant('books-drb');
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
  ownerA = h.callerFor(await h.identityFor(tenantA, { locs: [rootA, outletA] }));
  ownerB = h.callerFor(await h.identityFor(tenantB, { locs: [rootB, outletB] }));
  const ia = await h.principal(tenantA, { roleRef: 'accounts', scopeLocationId: rootA });
  accountsA = { identity: ia, caller: h.callerFor(ia) };
  const ib = await h.principal(tenantB, { roleRef: 'accounts', scopeLocationId: rootB });
  accountsB = { identity: ib, caller: h.callerFor(ib) };
}, 300_000);

afterAll(async () => {
  await h?.close();
});

// ---------------------------------------------------------------------------
// Late opening counts
// ---------------------------------------------------------------------------

describe('opening counts the opening position did not include', () => {
  let counted: string;

  it('nothing is late before the opening position is recorded', async () => {
    // 10 counted at 2,000 each.
    counted = await move(ownerA, tenantA, outletA, productA, 10n, 'OPENING', AS_AT, 20_000_000n);
    const r = await sweepLateOpeningCounts(h.db, opts(tenantA, accountsA.identity.userId));
    expect(r.examined).toBe(0);
  });

  it('the position records exactly which counts it took in, and those never post again', async () => {
    const ob = await accountsA.caller.books.recordOpeningBalance({
      idempotencyKey: uuidv7(), asAt: AS_AT, statedCapitalMinor: '20000', retainedEarningsMinor: '0',
    });
    expect(ob.posting).toMatchObject({ status: 'posted' });
    const snap = await h.db.withTenant(tenantA, async (tx) => (await tx.query<{ id: string }>(
      `select stock_movement_id as id from app.opening_balance_movement`)).rows.map((x) => x.id));
    expect(snap).toEqual([counted]);
    const r = await sweepLateOpeningCounts(h.db, opts(tenantA, accountsA.identity.userId));
    expect(r.outcomes.map((o) => o.sourceId)).not.toContain(counted);
  });

  it('a costed count synced later corrects the opening: Dr Inventory / Cr Retained earnings, dated no earlier than it', async () => {
    // Counted on the opening day at the outlet, recorded on a tablet that synced afterwards.
    const late = await move(ownerA, tenantA, outletA, productA, 3n, 'OPENING', '2026-07-31', 20_000_000n);
    const r = await sweepLateOpeningCounts(h.db, opts(tenantA, accountsA.identity.userId));
    expect(r.outcomes.find((o) => o.sourceId === late)?.result.status).toBe('posted');
    const j = await linesFor(tenantA, 'late_opening_count', late);
    expect(j.at('1300', outletA)).toBe(6_000n);
    expect(j.at('3900', rootA)).toBe(-6_000n);
    expect(j.at('1900', outletA)).toBe(-6_000n);
    expect(j.at('1900', rootA)).toBe(6_000n);
    expect(j.total).toBe(0n);
    expect(await entryDate(tenantA, late)).toBe(AS_AT);
  });

  it('an uncosted one waits for the costing method, then posts at the average', async () => {
    const late = await move(ownerA, tenantA, outletA, productA, 1n, 'OPENING', '2026-08-05');
    expect((await sweepLateOpeningCounts(h.db, opts(tenantA, accountsA.identity.userId))).outcomes.map((o) => o.sourceId))
      .not.toContain(late);
    const p = await accountsA.caller.books.proposePolicy({
      idempotencyKey: uuidv7(), costingMethod: 'WEIGHTED_AVERAGE', landedCostAllocation: null, creditLoss: null,
    });
    await accountsA.caller.books.confirmPolicy({ idempotencyKey: uuidv7(), policyId: (p as { policyId: string }).policyId });
    const r = await sweepLateOpeningCounts(h.db, opts(tenantA, accountsA.identity.userId));
    expect(r.outcomes.find((o) => o.sourceId === late)?.result.status).toBe('posted');
    // 13 costed at 2,000: the average is 2,000.
    expect((await linesFor(tenantA, 'late_opening_count', late)).at('1300', outletA)).toBe(2_000n);
    expect(await entryDate(tenantA, late)).toBe('2026-08-05');
  });
});

// ---------------------------------------------------------------------------
// Direct receipts
// ---------------------------------------------------------------------------

describe('receipts recorded straight on the stock ledger', () => {
  let costed: string;
  let uncosted: string;

  it('a receipt with a stated cost posts Dr Inventory / Cr GRNI where it arrived', async () => {
    costed = await move(ownerA, tenantA, outletA, productA, 5n, 'RECEIPT', '2026-08-10', 21_000_000n);
    const r = await sweepDirectReceipts(h.db, opts(tenantA, accountsA.identity.userId));
    expect(r.outcomes.find((o) => o.sourceId === costed)?.result.status).toBe('posted');
    const j = await linesFor(tenantA, 'direct_receipt', costed);
    expect(j.at('1300', outletA)).toBe(10_500n);
    expect(j.at('2150', outletA)).toBe(-10_500n);
    expect(j.rows).toBe(2);
  });

  it('one with no cost posts at the location\'s average', async () => {
    uncosted = await move(ownerA, tenantA, outletA, productA, 2n, 'RECEIPT', '2026-08-11');
    await sweepDirectReceipts(h.db, opts(tenantA, accountsA.identity.userId));
    // Costed in: 13 at 2,000 + 5 at 2,100 = 36,500 over 18 → 2,027.78 each; 2 → 4,055.56 → 4,056.
    expect((await linesFor(tenantA, 'direct_receipt', uncosted)).at('2150', outletA)).toBe(-4_056n);
  });

  it('every supplier is offered while unbilled direct receipts exist, and they are listed with their GRNI', async () => {
    const list = await accountsA.caller.books.supplierInvoiceDraft({});
    expect(list.directReceipts).toBe(2);
    expect(list.suppliers.map((s) => s.id)).toContain(supplierA);
    const d = await accountsA.caller.books.supplierInvoiceDraft({ supplierId: supplierA });
    expect(d.unbilledDirectReceipts.map((x) => [x.id, x.grniMinor])).toEqual([
      [costed, '10500'],
      [uncosted, '4056'],
    ]);
    // Named, so the person billing them can tell what came in.
    expect(d.unbilledDirectReceipts.every((x) => x.productName !== x.productId)).toBe(true);
  });

  it('a supplier invoice clears their GRNI, and the price difference goes to variance', async () => {
    const inv = await accountsA.caller.books.recordSupplierInvoice({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceRef: 'DIRECT-1', invoiceDate: '2026-08-20',
      totalMinor: '15000', movementIds: [costed, uncosted], taxes: [], locationId: outletA,
    });
    expect(inv).toMatchObject({ receiptsMinor: '14556', posting: { status: 'posted' } });
    const j = await linesFor(tenantA, 'supplier_invoice', inv.invoiceId);
    expect(j.at('2150', outletA)).toBe(14_556n);
    expect(j.at('2100', outletA)).toBe(-15_000n);
    expect(j.net.get('5100')).toBe(444n);
    expect(j.total).toBe(0n);
    // Both receipts' GRNI is cleared to the pesewa.
    for (const id of [costed, uncosted]) {
      const put = (await linesFor(tenantA, 'direct_receipt', id)).net.get('2150')!;
      expect(put).toBeLessThan(0n);
    }
    const left = await h.db.withTenant(tenantA, (tx) => directReceipts(tx, { uninvoiced: true }));
    expect(left).toEqual([]);
  });

  it('is billed once', async () => {
    await expect(accountsA.caller.books.recordSupplierInvoice({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceRef: 'DIRECT-2', invoiceDate: '2026-08-21',
      totalMinor: '1', movementIds: [costed], locationId: outletA,
    })).rejects.toThrow(/RECEIPT_ALREADY_INVOICED/);
  });

  it('an invoice must bill something', async () => {
    await expect(accountsA.caller.books.recordSupplierInvoice({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceRef: 'DIRECT-3', invoiceDate: '2026-08-21',
      totalMinor: '1', locationId: outletA,
    })).rejects.toThrow(/at least one receipt/);
  });

  it('an uncosted receipt that has not posted yet cannot be billed', async () => {
    // Tenant B has not confirmed its costing method: B's uncosted receipt waits.
    const waiting = await move(ownerB, tenantB, outletB, productB, 1n, 'RECEIPT', '2026-08-10');
    await sweepDirectReceipts(h.db, opts(tenantB, accountsB.identity.userId));
    const supplierB = await supplierByRef(tenantB, 'GHACEM');
    await expect(accountsB.caller.books.recordSupplierInvoice({
      idempotencyKey: uuidv7(), supplierId: supplierB, invoiceRef: 'B-1', invoiceDate: '2026-08-21',
      totalMinor: '1', movementIds: [waiting], locationId: outletB,
    })).rejects.toThrow(/RECEIPT_NOT_VALUED/);
  });
});

// ---------------------------------------------------------------------------
// Tenant isolation (CLAUDE.md §2.7 category 3)
// ---------------------------------------------------------------------------

describe('tenant isolation', () => {
  let bReceipt: string;

  beforeAll(async () => {
    bReceipt = await move(ownerB, tenantB, outletB, productB, 4n, 'RECEIPT', '2026-08-12', 10_000_000n);
    await sweepDirectReceipts(h.db, opts(tenantB, accountsB.identity.userId));
  });

  it('[isolation:books.supplierInvoiceDraft] B\'s direct receipts are never offered to A', async () => {
    const d = await accountsA.caller.books.supplierInvoiceDraft({ supplierId: supplierA });
    expect(d.unbilledDirectReceipts.map((x) => x.id)).not.toContain(bReceipt);
    const list = await accountsA.caller.books.supplierInvoiceDraft({});
    expect(list.directReceipts).toBe(0);
  });

  it('isolation — billing a direct receipt: naming B\'s answers as a stranger would', async () => {
    const attempt = (movementId: string) => accountsA.caller.books.recordSupplierInvoice({
      idempotencyKey: uuidv7(), supplierId: supplierA, invoiceRef: `X-${uuidv7().slice(-6)}`, invoiceDate: '2026-08-21',
      totalMinor: '1', movementIds: [movementId], locationId: outletA,
    }).catch((e: Error) => e.message);
    const ghost = await attempt(uuidv7());
    expect(await attempt(bReceipt)).toBe(ghost);
    expect(ghost).toMatch(/UNKNOWN_RECEIPT/);
  });

  it('isolation — the sweeps: A\'s never post B\'s receipts or counts', async () => {
    const lateB = await move(ownerB, tenantB, outletB, productB, 1n, 'OPENING', AS_AT, 10_000_000n);
    const a1 = await sweepDirectReceipts(h.db, opts(tenantA, accountsA.identity.userId));
    const a2 = await sweepLateOpeningCounts(h.db, opts(tenantA, accountsA.identity.userId));
    const seen = [...a1.outcomes, ...a2.outcomes].map((o) => o.sourceId);
    expect(seen).not.toContain(bReceipt);
    expect(seen).not.toContain(lateB);
    // B has no opening position, so B's count is not late — it is still on its way into one.
    expect((await sweepLateOpeningCounts(h.db, opts(tenantB, accountsB.identity.userId))).examined).toBe(0);
    expect((await linesFor(tenantB, 'direct_receipt', bReceipt)).at('2150', outletB)).toBe(-4_000n);
    expect((await linesFor(tenantA, 'direct_receipt', bReceipt)).rows).toBe(0);
  });
});
