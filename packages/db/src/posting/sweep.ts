/**
 * THE POSTING SWEEP — settled sales and closed tills become journal entries.
 *
 * Building the ledger's read surface exposed that `postDocument` had NO
 * production caller: the engine, the rules and the statements were all real,
 * and no settled document ever reached them outside a test. Track A was
 * reported complete with that gap in it — this file is the correction, and
 * docs/phase3-status.md now records the miss rather than papering over it.
 *
 * ── WHAT IT DOES ──────────────────────────────────────────────────────────
 * Finds settled documents with no journal entry and posts each through the
 * ordinary engine. Everything the engine guarantees applies unchanged: a
 * failure opens a posting_exception and NEVER touches the document; a retry
 * that fails the same way updates the exception; a retry that succeeds
 * resolves it; a document already posted is a duplicate, not a second entry.
 *
 *   · `sweepSettledSales`       — rules 1, 1b, 2, 3. THE TENDER COMES FROM
 *     `app.sale_tender`, one debit per settlement role (migration 0021). It
 *     used to be INFERRED from whether a CHARGE credit entry named the sale,
 *     with everything else booked as till cash — which put every mobile-money
 *     and bank receipt in the drawer account, where momo reconciliation could
 *     never find it (05 §5.6.2 rule 4b's warning, made true by default).
 *   · `sweepClosedCashSessions` — rules 11 and 11b, from the figures the close
 *     froze on `app.cash_session` (migration 0020).
 *
 * ── WHAT IT DELIBERATELY DOES NOT HAVE ────────────────────────────────────
 * A schedule. There is still no nightly job anywhere in this system (a
 * recorded gap since Phase 1), and inventing a scheduler inside a sweep
 * would hide that. It runs when called: the dev script, the drill, a test,
 * and — once Track B exists — whatever scheduler the platform grows. Every
 * caller is visible.
 *
 * ── COGS IS ABSENT, AND THAT IS Q16'S GATE, NOT A BUG ─────────────────────
 * The sale rule takes a cost; costing at moving weighted average is a
 * METHOD DECISION the §2.8 accountant owns (open-questions Q16), and no
 * costing implementation exists. The sweep passes cost 0, `saleEntry` emits
 * no cost pair for it (tested behaviour), and every statement built from
 * these postings shows revenue with NO cost of sales. The draft-CoA review
 * document says this in bold: gross profit is not readable from these books
 * until Q16 is answered. Inventing a cost basis to make the statements look
 * finished would be the same defect as guessing a withholding figure.
 */
import type { PostingRunner, PostResult } from './engine.js';
import { postDocument, recordRuleFailure } from './engine.js';
import { lineNetMinor } from '@erp/money';
import type { Queryable } from '../testing/harness.js';
import { costingInForce, costOfMovementIds, costOfMovements, directReceipts, latestPolicy, payPeriodOwed, valueOfMovement } from './books.js';
import {
  cashSessionCloseEntry,
  creditLossAllowanceEntry,
  depreciationRunEntry,
  equityEventEntry,
  fixedAssetAcquisitionEntry,
  fixedAssetDisposalEntry,
  incomeTaxPaymentEntry,
  incomeTaxProvisionEntry,
  inventoryWriteDownEntry,
  loanReceiptEntry,
  loanRepaymentEntry,
  manualJournalEntry,
  purchaseReturnEntry,
  supplierPaymentEntry,
  type EquityEventKind,
  expenseEntry,
  expenseVoidEntry,
  goodsReceiptEntry,
  isSettlementRole,
  landedCostEntry,
  openingBalanceEntry,
  payrollEntry,
  payrollPaymentEntry,
  saleEntry,
  saleReturnEntry,
  stockAdjustmentEntry,
  transferHalfEntry,
  directReceiptEntry,
  lateOpeningCountEntry,
  supplierInvoiceEntry,
  taxSettlementEntry,
  UnbalancedRuleError,
  writeOffEntry,
  type ExpenseDocument,
  type ExpensePaidFrom,
  type PaidFrom,
  type PayrollLiability,
  type ProposedEntry,
  type SaleTenderPart,
} from './rules.js';

export interface SweepOptions {
  readonly tenantId: string;
  readonly postedBy: string;
  readonly postingRuleVersion: number;
  /** Documents per invocation. The rest wait for the next call — visible, bounded. */
  readonly limit?: number;
}

export interface SweepResult {
  readonly examined: number;
  readonly posted: number;
  readonly duplicates: number;
  readonly exceptions: number;
  /** Per-sale outcomes, for the caller that wants to report. */
  readonly outcomes: readonly { saleId: string; result: PostResult }[];
}

export interface SessionSweepResult {
  readonly examined: number;
  readonly posted: number;
  readonly duplicates: number;
  readonly exceptions: number;
  readonly outcomes: readonly { sessionId: string; result: PostResult }[];
}

interface SaleRow {
  id: string;
  location_id: string;
  business_date: string;
  customer_id: string | null;
  subtotal_net_minor: string;
  discount_minor: string;
}

interface TaxRow {
  sale_id: string;
  tax_code: string;
  tax_minor: string;
}

interface TenderRow {
  sale_id: string;
  posting_role: string;
  amount_minor: string;
}

export async function sweepSettledSales(
  runner: PostingRunner,
  opts: SweepOptions,
): Promise<SweepResult> {
  // Read the worklist in one transaction; post each sale in its own, so one
  // bad mapping cannot roll back ninety-nine good postings.
  const { sales, taxes, tenders, costs } = await runner.withTenant(opts.tenantId, async (tx) => {
    const s = await tx.query<SaleRow>(
      `select s.id, s.location_id, s.business_date::text, s.customer_id,
              s.subtotal_net_minor::text, s.discount_minor::text
         from app.sale s
        where s.deleted_at is null
          and s.voids_sale_id is null
          and not exists (
            select 1 from app.journal_entry je
             where je.source_id = s.id and je.reverses_entry_id is null)
        order by s.business_date, s.id
        limit $1`,
      [opts.limit ?? 500],
    );
    const ids = s.rows.map((r) => r.id);
    if (ids.length === 0) {
      return { sales: s.rows, taxes: [] as TaxRow[], tenders: [] as TenderRow[], costs: new Map<string, bigint | UnbalancedRuleError>() };
    }
    const t = await tx.query<TaxRow>(
      `select sale_id, tax_code, sum(tax_minor)::bigint::text as tax_minor
         from app.sale_tax_line
        where sale_id = any($1::uuid[]) and deleted_at is null
        group by sale_id, tax_code
        order by sale_id, tax_code`,
      [ids],
    );
    // THE TENDER IS RECORDED, NOT INFERRED. One row per (sale, role): the
    // method's own name and code are the tenant's words and are never read.
    const tn = await tx.query<TenderRow>(
      `select st.sale_id, m.posting_role, sum(st.amount_minor)::bigint::text as amount_minor
         from app.sale_tender st
         join app.tender_method m on m.tenant_id = st.tenant_id and m.id = st.method_id
        where st.sale_id = any($1::uuid[])
        group by st.sale_id, m.posting_role
        order by st.sale_id, m.posting_role`,
      [ids],
    );
    // COST OF SALES, once the accountant has confirmed the method (Q16).
    // Before that the cost is OMITTED, not estimated — see the header.
    const costs = new Map<string, bigint | UnbalancedRuleError>();
    if (costingInForce(await latestPolicy(tx))) {
      for (const sale of s.rows) {
        try {
          costs.set(sale.id, await costOfMovements(tx, 'SALE', sale.id, sale.business_date));
        } catch (err) {
          if (!(err instanceof UnbalancedRuleError)) throw err;
          costs.set(sale.id, err);
        }
      }
    }
    return { sales: s.rows, taxes: t.rows, tenders: tn.rows, costs };
  });

  const taxBySale = new Map<string, { taxCode: string; taxMinor: bigint }[]>();
  for (const t of taxes) {
    const list = taxBySale.get(t.sale_id) ?? [];
    list.push({ taxCode: t.tax_code, taxMinor: BigInt(t.tax_minor) });
    taxBySale.set(t.sale_id, list);
  }
  const tendersBySale = new Map<string, SaleTenderPart[]>();
  const badRoleBySale = new Map<string, string>();
  for (const t of tenders) {
    if (!isSettlementRole(t.posting_role)) {
      // Migration 0020's CHECK makes this unreachable; if it is ever reached
      // the sale must NOT post with the part silently dropped.
      badRoleBySale.set(t.sale_id, t.posting_role);
      continue;
    }
    const list = tendersBySale.get(t.sale_id) ?? [];
    list.push({ role: t.posting_role, amountMinor: BigInt(t.amount_minor) });
    tendersBySale.set(t.sale_id, list);
  }

  const outcomes: { saleId: string; result: PostResult }[] = [];
  let posted = 0;
  let duplicates = 0;
  let exceptions = 0;

  const postOpts = {
    tenantId: opts.tenantId,
    postedBy: opts.postedBy,
    postingRuleVersion: opts.postingRuleVersion,
  };
  for (const sale of sales) {
    let result: PostResult;
    try {
      const badRole = badRoleBySale.get(sale.id);
      if (badRole !== undefined) {
        throw new UnbalancedRuleError('sale', `sale ${sale.id} has a tender on role ${badRole}`);
      }
      const cost = costs.get(sale.id) ?? 0n;
      if (cost instanceof UnbalancedRuleError) throw cost;
      // The customer rides along whenever the sale names one; the rule puts it
      // on the AR line and nowhere else, so a cash sale by a KNOWN customer
      // still debits the till where the money is.
      const doc = saleEntry({
        saleId: sale.id,
        locationId: sale.location_id,
        businessDate: sale.business_date,
        tenders: tendersBySale.get(sale.id) ?? [],
        ...(sale.customer_id !== null ? { customerId: sale.customer_id } : {}),
        revenueMinor: BigInt(sale.subtotal_net_minor),
        discountMinor: BigInt(sale.discount_minor),
        taxes: taxBySale.get(sale.id) ?? [],
        // Q16: zero until the accountant confirms the costing method (0041).
        costMinor: cost,
      });
      result = await postDocument(runner, doc, postOpts);
    } catch (err) {
      if (!(err instanceof UnbalancedRuleError)) throw err;
      result = await recordRuleFailure(runner, postOpts, {
        sourceKind: 'cash_sale',
        sourceId: sale.id,
        locationId: sale.location_id,
        documentDate: sale.business_date,
      }, err);
    }
    outcomes.push({ saleId: sale.id, result });
    if (result.status === 'posted') posted += 1;
    else if (result.status === 'duplicate') duplicates += 1;
    else exceptions += 1;
  }

  return { examined: sales.length, posted, duplicates, exceptions, outcomes };
}

export interface ReturnSweepResult {
  readonly examined: number;
  readonly posted: number;
  readonly duplicates: number;
  readonly exceptions: number;
  readonly outcomes: readonly { returnId: string; result: PostResult }[];
}

interface ReturnRow {
  id: string;
  kind: 'VOID' | 'RETURN';
  location_id: string;
  business_date: string;
  customer_id: string | null;
  subtotal_net_minor: string;
  discount_minor: string;
}

/**
 * Voids and returns (migration 0030) → a void's mirrored sale entry, or rule
 * 10's contra-revenue entry for a return (`saleReturnEntry`). The refund is
 * RECORDED on `app.sale_return_refund`, one part per role, exactly as a sale's
 * tender is — never inferred. Cost is 0 for the same Q16 reason as the sale
 * sweep: a return posts no COGS reversal until a costing method exists, which
 * keeps the two halves symmetric rather than reversing a cost never booked.
 */
export async function sweepSaleReturns(runner: PostingRunner, opts: SweepOptions): Promise<ReturnSweepResult> {
  const { docs, taxes, refunds, costs } = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<ReturnRow>(
      `select r.id, r.kind, r.location_id, r.business_date::text, r.customer_id,
              r.subtotal_net_minor::text, r.discount_minor::text
         from app.sale_return r
        where not exists (
            select 1 from app.journal_entry je
             where je.source_id = r.id and je.reverses_entry_id is null)
        order by r.business_date, r.id
        limit $1`,
      [opts.limit ?? 500],
    );
    const ids = r.rows.map((x) => x.id);
    if (ids.length === 0) {
      return { docs: r.rows, taxes: [] as TaxRow[], refunds: [] as TenderRow[], costs: new Map<string, bigint | UnbalancedRuleError>() };
    }
    const t = await tx.query<TaxRow>(
      `select return_id as sale_id, tax_code, sum(tax_minor)::bigint::text as tax_minor
         from app.sale_return_tax_line where return_id = any($1::uuid[])
        group by return_id, tax_code order by return_id, tax_code`,
      [ids],
    );
    const rf = await tx.query<TenderRow>(
      `select rf.return_id as sale_id, m.posting_role, sum(rf.amount_minor)::bigint::text as amount_minor
         from app.sale_return_refund rf
         join app.tender_method m on m.tenant_id = rf.tenant_id and m.id = rf.method_id
        where rf.return_id = any($1::uuid[])
        group by rf.return_id, m.posting_role order by rf.return_id, m.posting_role`,
      [ids],
    );
    const costs = new Map<string, bigint | UnbalancedRuleError>();
    if (costingInForce(await latestPolicy(tx))) {
      for (const d of r.rows) {
        try {
          costs.set(d.id, await costOfMovements(tx, 'SALE_RETURN', d.id, d.business_date));
        } catch (err) {
          if (!(err instanceof UnbalancedRuleError)) throw err;
          costs.set(d.id, err);
        }
      }
    }
    return { docs: r.rows, taxes: t.rows, refunds: rf.rows, costs };
  });

  const taxBy = new Map<string, { taxCode: string; taxMinor: bigint }[]>();
  for (const t of taxes) {
    const list = taxBy.get(t.sale_id) ?? [];
    list.push({ taxCode: t.tax_code, taxMinor: BigInt(t.tax_minor) });
    taxBy.set(t.sale_id, list);
  }
  const refundBy = new Map<string, SaleTenderPart[]>();
  const badRoleBy = new Map<string, string>();
  for (const r of refunds) {
    if (!isSettlementRole(r.posting_role)) {
      badRoleBy.set(r.sale_id, r.posting_role);
      continue;
    }
    const list = refundBy.get(r.sale_id) ?? [];
    list.push({ role: r.posting_role, amountMinor: BigInt(r.amount_minor) });
    refundBy.set(r.sale_id, list);
  }

  const postOpts = { tenantId: opts.tenantId, postedBy: opts.postedBy, postingRuleVersion: opts.postingRuleVersion };
  const outcomes: { returnId: string; result: PostResult }[] = [];
  let posted = 0;
  let duplicates = 0;
  let exceptions = 0;
  for (const d of docs) {
    let result: PostResult;
    try {
      const badRole = badRoleBy.get(d.id);
      if (badRole !== undefined) throw new UnbalancedRuleError('sale_return', `return ${d.id} refunds on role ${badRole}`);
      const cost = costs.get(d.id) ?? 0n;
      if (cost instanceof UnbalancedRuleError) throw cost;
      const entry = saleReturnEntry({
        returnId: d.id,
        kind: d.kind,
        locationId: d.location_id,
        businessDate: d.business_date,
        refunds: refundBy.get(d.id) ?? [],
        ...(d.customer_id !== null ? { customerId: d.customer_id } : {}),
        revenueMinor: BigInt(d.subtotal_net_minor),
        discountMinor: BigInt(d.discount_minor),
        taxes: taxBy.get(d.id) ?? [],
        costMinor: cost, // Q16 — zero until the costing method is confirmed (0041)
      });
      result = await postDocument(runner, entry, postOpts);
    } catch (err) {
      if (!(err instanceof UnbalancedRuleError)) throw err;
      result = await recordRuleFailure(runner, postOpts, {
        sourceKind: d.kind === 'VOID' ? 'sale_void' : 'sale_return',
        sourceId: d.id,
        locationId: d.location_id,
        documentDate: d.business_date,
      }, err);
    }
    outcomes.push({ returnId: d.id, result });
    if (result.status === 'posted') posted += 1;
    else if (result.status === 'duplicate') duplicates += 1;
    else exceptions += 1;
  }
  return { examined: docs.length, posted, duplicates, exceptions, outcomes };
}

interface SessionRow {
  id: string;
  location_id: string;
  business_date: string;
  banked_minor: string | null;
  variance_minor: string | null;
}

/**
 * Closed tills → rules 11 and 11b.
 *
 * The worklist is CLOSED sessions with something to post — cash banked, or a
 * count that disagreed with the drawer. A till counted to the pesewa with
 * nothing banked is a document with no ledger consequence, and the rule
 * refuses to fabricate an entry for it; it is simply not on the list. An
 * auto-closed session (nobody counted) has no variance and posts only what
 * was banked, which for an auto-close is nothing.
 */
export async function sweepClosedCashSessions(
  runner: PostingRunner,
  opts: SweepOptions,
): Promise<SessionSweepResult> {
  const sessions = await runner.withTenant(opts.tenantId, async (tx) => {
    const res = await tx.query<SessionRow>(
      `select cs.id, cs.location_id, cs.business_date::text,
              cs.banked_minor::text, cs.variance_minor::text
         from app.cash_session cs
        where cs.status = 'CLOSED'
          and (coalesce(cs.banked_minor, 0) > 0 or coalesce(cs.variance_minor, 0) <> 0)
          and not exists (
            select 1 from app.journal_entry je
             where je.source_id = cs.id and je.reverses_entry_id is null)
        order by cs.business_date, cs.id
        limit $1`,
      [opts.limit ?? 500],
    );
    return res.rows;
  });

  const outcomes: { sessionId: string; result: PostResult }[] = [];
  let posted = 0;
  let duplicates = 0;
  let exceptions = 0;
  const postOpts = {
    tenantId: opts.tenantId,
    postedBy: opts.postedBy,
    postingRuleVersion: opts.postingRuleVersion,
  };
  for (const s of sessions) {
    let result: PostResult;
    try {
      const doc = cashSessionCloseEntry({
        sessionId: s.id,
        locationId: s.location_id,
        businessDate: s.business_date,
        bankedMinor: s.banked_minor === null ? 0n : BigInt(s.banked_minor),
        varianceMinor: s.variance_minor === null ? 0n : BigInt(s.variance_minor),
      });
      result = await postDocument(runner, doc, postOpts);
    } catch (err) {
      if (!(err instanceof UnbalancedRuleError)) throw err;
      result = await recordRuleFailure(runner, postOpts, {
        sourceKind: 'cash_session_close',
        sourceId: s.id,
        locationId: s.location_id,
        documentDate: s.business_date,
      }, err);
    }
    outcomes.push({ sessionId: s.id, result });
    if (result.status === 'posted') posted += 1;
    else if (result.status === 'duplicate') duplicates += 1;
    else exceptions += 1;
  }
  return { examined: sessions.length, posted, duplicates, exceptions, outcomes };
}

// ===========================================================================
// GROUP A (0040) — goods receipts, expenses, payroll and write-offs.
//
// Same contract as every sweep above: the worklist is settled documents with
// no journal entry; each posts in its own transaction; a failure becomes a
// posting_exception and never touches the document; a document already
// posted is a duplicate, not a second entry.
// ===========================================================================

/** One sweep's tally. `outcomes` carries the per-document result. */
export interface DocumentSweepResult {
  readonly examined: number;
  readonly posted: number;
  readonly duplicates: number;
  readonly exceptions: number;
  readonly outcomes: readonly { sourceId: string; result: PostResult }[];
}

interface Postable {
  readonly sourceKind: string;
  readonly sourceId: string;
  readonly locationId: string;
  readonly documentDate: string;
  /** Builds the entry. A rule refusal (UnbalancedRuleError) becomes an exception. */
  readonly build: () => ProposedEntry;
}

async function postEach(
  runner: PostingRunner,
  opts: SweepOptions,
  docs: readonly Postable[],
  after?: (doc: Postable, result: PostResult) => Promise<void>,
): Promise<DocumentSweepResult> {
  const postOpts = { tenantId: opts.tenantId, postedBy: opts.postedBy, postingRuleVersion: opts.postingRuleVersion };
  const outcomes: { sourceId: string; result: PostResult }[] = [];
  let posted = 0;
  let duplicates = 0;
  let exceptions = 0;
  for (const d of docs) {
    let result: PostResult;
    try {
      result = await postDocument(runner, d.build(), postOpts);
    } catch (err) {
      if (!(err instanceof UnbalancedRuleError)) throw err;
      result = await recordRuleFailure(runner, postOpts, d, err);
    }
    if (after !== undefined) await after(d, result);
    outcomes.push({ sourceId: d.sourceId, result });
    if (result.status === 'posted') posted += 1;
    else if (result.status === 'duplicate') duplicates += 1;
    else exceptions += 1;
  }
  return { examined: docs.length, posted, duplicates, exceptions, outcomes };
}

/** No journal entry names this document yet (reversals aside). */
const UNPOSTED = (alias: string) => `not exists (
  select 1 from app.journal_entry je
   where je.source_id = ${alias}.id and je.reverses_entry_id is null)`;

// ---------------------------------------------------------------------------
// Goods receipts → Dr INVENTORY / Dr INPUT_TAX / Cr GRNI
// ---------------------------------------------------------------------------

/**
 * Receipts with a value or a tax to post. A receipt of free goods with no tax
 * has no ledger consequence and is not on the list, the way a till counted to
 * the pesewa with nothing banked is not (rule 11).
 *
 * The tax lines are read whatever the switch says NOW: they were captured
 * because the switch was on, or because a device's cached setting was, and in
 * both cases they are what the supplier's invoice charged.
 */
export async function sweepGoodsReceipts(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { receipts, lines, taxes } = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<{ id: string; location_id: string; business_date: string; supplier_id: string }>(
      `select gr.id, gr.location_id, gr.business_date::text, gr.supplier_id
         from app.goods_receipt gr
        where ${UNPOSTED('gr')}
          and (exists (select 1 from app.goods_receipt_line l
                        where l.goods_receipt_id = gr.id and l.line_net_minor > 0)
               or exists (select 1 from app.goods_receipt_tax_line t where t.goods_receipt_id = gr.id))
        order by gr.business_date, gr.id
        limit $1`,
      [opts.limit ?? 500],
    );
    const ids = r.rows.map((x) => x.id);
    if (ids.length === 0) return { receipts: r.rows, lines: [], taxes: [] };
    // Per LINE, not summed in SQL: the value that entered stock is rounded
    // once per line (half-up, at the stocking unit's scale) exactly as
    // receiving.ts valued the movement, and summing first would round once
    // per receipt and drift from the stock valuation.
    const l = await tx.query<{
      goods_receipt_id: string; category_id: string; stock_tracking: string;
      line_net_minor: string; qty_stock: string; qty_stock_scale: number; stock_unit_cost_e4: string;
    }>(
      `select l.goods_receipt_id, p.category_id, p.stock_tracking, l.line_net_minor::text,
              l.qty_stock::text, l.qty_stock_scale, l.stock_unit_cost_e4::text
         from app.goods_receipt_line l
         join app.product p on p.tenant_id = l.tenant_id and p.id = l.product_id
        where l.goods_receipt_id = any($1::uuid[])
        order by l.goods_receipt_id, l.line_no`,
      [ids],
    );
    const t = await tx.query<{ goods_receipt_id: string; tax_code: string; tax_minor: string; input_deductible: boolean }>(
      `select goods_receipt_id, tax_code, tax_minor::text, input_deductible
         from app.goods_receipt_tax_line
        where goods_receipt_id = any($1::uuid[])
        order by goods_receipt_id, tax_code`,
      [ids],
    );
    return { receipts: r.rows, lines: l.rows, taxes: t.rows };
  });

  const linesBy = groupBy(lines, (x) => x.goods_receipt_id);
  const taxesBy = groupBy(taxes, (x) => x.goods_receipt_id);
  return postEach(
    runner,
    opts,
    receipts.map((gr) => ({
      sourceKind: 'goods_receipt',
      sourceId: gr.id,
      locationId: gr.location_id,
      documentDate: gr.business_date,
      build: () =>
        goodsReceiptEntry({
          receiptId: gr.id,
          locationId: gr.location_id,
          businessDate: gr.business_date,
          supplierId: gr.supplier_id,
          lines: (linesBy.get(gr.id) ?? []).map((x) => ({
            productCategoryId: x.category_id,
            stocked: x.stock_tracking === 'STOCKED',
            netMinor: BigInt(x.line_net_minor),
            stockValueMinor: lineNetMinor(BigInt(x.qty_stock), x.qty_stock_scale, BigInt(x.stock_unit_cost_e4), 'half-up'),
          })),
          taxes: (taxesBy.get(gr.id) ?? []).map((x) => ({
            taxCode: x.tax_code,
            taxMinor: BigInt(x.tax_minor),
            inputDeductible: x.input_deductible,
          })),
        }),
    })),
  );
}

// ---------------------------------------------------------------------------
// Expenses and their voids → Dr OPERATING_EXPENSE / Cr cash, bank or momo
// ---------------------------------------------------------------------------

interface ExpenseRow {
  id: string;
  location_id: string | null;
  expense_date: string;
  category_id: string;
  amount_minor: string;
  paid_from: ExpensePaidFrom;
}

/**
 * The location an expense "for the whole business" posts to: the ROOT of the
 * tenant's location tree. 05 §5.5.2 rejects a nullable location on a journal
 * line — Σ(by location) must equal the consolidated figure — and the root is
 * the node the books already treat as "the tenant" (gl.view is held there).
 * Not exactly one root is a tree the books cannot read, and every such
 * expense opens an exception saying so.
 */
async function rootLocation(tx: Queryable): Promise<string | null> {
  const r = await tx.query<{ id: string }>(
    `select id from app.location where parent_id is null and deleted_at is null order by id limit 2`,
  );
  return r.rows.length === 1 ? r.rows[0]!.id : null;
}

function expenseDoc(e: ExpenseRow, root: string | null): ExpenseDocument {
  const locationId = e.location_id ?? root;
  if (locationId === null) {
    throw new UnbalancedRuleError(
      'expense',
      'an expense for the whole business needs the tenant to have exactly one root location to book it at',
    );
  }
  return {
    expenseId: e.id,
    locationId,
    businessDate: e.expense_date,
    expenseCategoryId: e.category_id,
    amountMinor: BigInt(e.amount_minor),
    paidFrom: e.paid_from,
  };
}

const EXPENSE_COLUMNS = `e.id, e.location_id, e.expense_date::text, e.category_id, e.amount_minor::text, e.paid_from`;

/**
 * Expenses, then their voids. An expense that was voided still posts, and so
 * does its void: the pair nets to nothing on every account, and both stay in
 * the audit trail — the sale/void shape (05 §5.3).
 */
export async function sweepExpenses(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { expenses, voids, root } = await runner.withTenant(opts.tenantId, async (tx) => {
    const e = await tx.query<ExpenseRow>(
      `select ${EXPENSE_COLUMNS} from app.expense e
        where ${UNPOSTED('e')}
        order by e.expense_date, e.id limit $1`,
      [opts.limit ?? 500],
    );
    const v = await tx.query<ExpenseRow & { void_id: string }>(
      `select v.id as void_id, ${EXPENSE_COLUMNS}
         from app.expense_void v
         join app.expense e on e.tenant_id = v.tenant_id and e.id = v.expense_id
        where ${UNPOSTED('v')}
        order by e.expense_date, v.id limit $1`,
      [opts.limit ?? 500],
    );
    return { expenses: e.rows, voids: v.rows, root: await rootLocation(tx) };
  });

  const fallbackLocation = (row: ExpenseRow): string | null => row.location_id ?? root;
  const docs: Postable[] = [];
  for (const e of expenses) {
    const at = fallbackLocation(e);
    if (at === null) continue; // see the tally below: unreportable without a location
    docs.push({
      sourceKind: 'expense', sourceId: e.id, locationId: at, documentDate: e.expense_date,
      build: () => expenseEntry(expenseDoc(e, root)),
    });
  }
  for (const v of voids) {
    const at = fallbackLocation(v);
    if (at === null) continue;
    docs.push({
      sourceKind: 'expense_void', sourceId: v.void_id, locationId: at, documentDate: v.expense_date,
      build: () => expenseVoidEntry(v.void_id, expenseDoc(v, root)),
    });
  }
  const result = await postEach(runner, opts, docs);
  // A whole-business expense in a tenant with no single root cannot even be
  // written down as an exception — posting_exception.location_id is NOT NULL.
  // It is COUNTED, so the job's tally shows the gap rather than hiding it.
  const unplaced = expenses.length + voids.length - docs.length;
  return { ...result, examined: result.examined + unplaced, exceptions: result.exceptions + unplaced };
}

// ---------------------------------------------------------------------------
// Payroll → rule 9, from the bureau's figures
// ---------------------------------------------------------------------------

/**
 * Pay periods the bureau has RETURNED (0017's walk: open → exported →
 * returned → posted → paid). Every credit is a bureau figure; nothing here
 * computes a withholding (CLAUDE.md §2.4). Dated on the period's last day.
 *
 * On posting — or on finding the entry already there — the period moves to
 * `posted` and records its journal entry, which is the field 0017 left for
 * exactly this. That second write is separate from the posting transaction,
 * so the period may lag its entry by one sweep; it never runs ahead of it.
 */
export async function sweepPayroll(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { periods, entries } = await runner.withTenant(opts.tenantId, async (tx) => {
    const p = await tx.query<{ id: string; ends_on: string; location_id: string | null }>(
      `select pp.id, pp.ends_on::text,
              (select pe.location_id from app.payroll_entry pe
                where pe.pay_period_id = pp.id order by pe.employee_id limit 1) as location_id
         from app.pay_period pp
        where pp.status = 'returned' and pp.journal_entry_id is null
        order by pp.ends_on, pp.id limit $1`,
      [opts.limit ?? 500],
    );
    const ids = p.rows.map((x) => x.id);
    if (ids.length === 0) return { periods: p.rows, entries: [] };
    const e = await tx.query<{
      pay_period_id: string; employee_id: string; location_id: string;
      base_pay_minor: string; overtime_minor: string; allowances_minor: string; commission_minor: string;
      tax: string | null; social: string | null; other: string | null; employer: string | null; net: string | null;
    }>(
      `select pay_period_id, employee_id, location_id,
              base_pay_minor::text, overtime_minor::text, allowances_minor::text, commission_minor::text,
              bureau_employee_tax_minor::text as tax, bureau_employee_social_minor::text as social,
              bureau_other_deductions_minor::text as other, bureau_employer_social_minor::text as employer,
              bureau_net_pay_minor::text as net
         from app.payroll_entry where pay_period_id = any($1::uuid[])
        order by pay_period_id, employee_id`,
      [ids],
    );
    return { periods: p.rows, entries: e.rows };
  });

  const by = groupBy(entries, (x) => x.pay_period_id);
  const docs: Postable[] = periods
    .filter((p) => p.location_id !== null)
    .map((p) => ({
      sourceKind: 'payroll',
      sourceId: p.id,
      locationId: p.location_id!,
      documentDate: p.ends_on,
      build: () => {
        const rows = by.get(p.id) ?? [];
        return payrollEntry({
          payPeriodId: p.id,
          businessDate: p.ends_on,
          lines: rows.map((r) => {
            if (r.tax === null || r.social === null || r.other === null || r.employer === null || r.net === null) {
              // 0017's pe_bureau_complete makes this unreachable for a returned
              // period; refused by name if it is ever reached, never zero-filled.
              throw new UnbalancedRuleError('payroll', `employee ${r.employee_id} has no bureau figures`);
            }
            return {
              employeeId: r.employee_id,
              locationId: r.location_id,
              nonCommissionGrossMinor: BigInt(r.base_pay_minor) + BigInt(r.overtime_minor) + BigInt(r.allowances_minor),
              commissionMinor: BigInt(r.commission_minor),
              bureauEmployeeTaxMinor: BigInt(r.tax),
              bureauEmployeeSocialMinor: BigInt(r.social),
              bureauOtherDeductionsMinor: BigInt(r.other),
              bureauEmployerSocialMinor: BigInt(r.employer),
              bureauNetPayMinor: BigInt(r.net),
            };
          }),
        });
      },
    }));

  return postEach(runner, opts, docs, async (d, result) => {
    if (result.status !== 'posted' && result.status !== 'duplicate') return;
    await runner.withTenant(opts.tenantId, async (tx) => {
      await tx.query(
        `update app.pay_period
            set status = 'posted', posted_at = coalesce(posted_at, transaction_timestamp()),
                journal_entry_id = $2, updated_at = transaction_timestamp()
          where id = $1 and status = 'returned'`,
        [d.sourceId, result.journalEntryId],
      );
    });
  });
}

// ---------------------------------------------------------------------------
// Write-offs → Dr BAD_DEBT_EXPENSE / Cr AR_TRADE at the obligation's location
// ---------------------------------------------------------------------------

/**
 * A WRITE_OFF credit entry clears AR where the charge was raised — read off
 * the charge it applies to, and that charge's sale. A write-off applied to no
 * charge, or to one no sale raised (a manual charge), names no location whose
 * receivable it clears, and opens an exception rather than guessing one: a
 * guess is the mis-attribution the control-account rule exists to prevent.
 * Such an exception is recorded at the root location, the only place that is
 * not a guess about the obligation.
 */
export async function sweepWriteOffs(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { rows, root } = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<{
      id: string; business_date: string; amount_minor: string; customer_id: string;
      obligation_location_id: string | null;
    }>(
      `select ce.id, ce.business_date::text, ce.amount_minor::text, ca.customer_id,
              s.location_id as obligation_location_id
         from app.credit_entry ce
         join app.customer_account ca on ca.tenant_id = ce.tenant_id and ca.id = ce.account_id
         left join app.credit_entry ch
                on ch.tenant_id = ce.tenant_id and ch.id = ce.applies_to_id and ch.source_kind = 'SALE'
         left join app.sale s on s.tenant_id = ch.tenant_id and s.id = ch.source_id
        where ce.kind = 'WRITE_OFF' and ${UNPOSTED('ce')}
        order by ce.business_date, ce.id limit $1`,
      [opts.limit ?? 500],
    );
    return { rows: r.rows, root: await rootLocation(tx) };
  });

  const docs: Postable[] = [];
  for (const w of rows) {
    const at = w.obligation_location_id ?? root;
    if (at === null) continue;
    docs.push({
      sourceKind: 'credit_write_off',
      sourceId: w.id,
      locationId: at,
      documentDate: w.business_date,
      build: () => {
        if (w.obligation_location_id === null) {
          throw new UnbalancedRuleError(
            'write_off',
            'this write-off is not applied to a charge raised by a sale, so the ledger cannot tell which location\'s receivable it clears',
          );
        }
        return writeOffEntry({
          creditEntryId: w.id,
          obligationLocationId: w.obligation_location_id,
          businessDate: w.business_date,
          customerId: w.customer_id,
          // WRITE_OFF is stored negative (ce_sign); the rule takes a magnitude.
          amountMinor: -BigInt(w.amount_minor),
        });
      },
    });
  }
  const result = await postEach(runner, opts, docs);
  const unplaced = rows.length - docs.length;
  return { ...result, examined: result.examined + unplaced, exceptions: result.exceptions + unplaced };
}

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    const list = m.get(k);
    if (list === undefined) m.set(k, [r]);
    else list.push(r);
  }
  return m;
}

// ===========================================================================
// GROUP B (0041)
// ===========================================================================

// ---------------------------------------------------------------------------
// Payroll payments → Dr <payable> where raised / Cr the account paid from
// ---------------------------------------------------------------------------

/**
 * The amounts are re-read from the pay period's bureau figures at posting
 * time and must equal what the payment recorded. A pay period cannot change
 * once posted (0017), so a disagreement means something is wrong, and it
 * opens an exception rather than posting either figure.
 *
 * Paying NET PAY moves the period to `paid`, the last step of 0017's walk.
 */
export async function sweepPayrollPayments(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const rows = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<{
      id: string; pay_period_id: string; liability: PayrollLiability; amount_minor: string;
      paid_on: string; paid_from: PaidFrom; location_id: string;
    }>(
      `select p.id, p.pay_period_id, p.liability, p.amount_minor::text, p.paid_on::text, p.paid_from, p.location_id
         from app.payroll_payment p
        where ${UNPOSTED('p')}
        order by p.paid_on, p.id limit $1`,
      [opts.limit ?? 500],
    );
    const out = [];
    for (const x of r.rows) out.push({ ...x, owed: await payPeriodOwed(tx, x.pay_period_id, x.liability) });
    return out;
  });
  const docs: Postable[] = rows.map((p) => ({
    sourceKind: 'payroll_payment',
    sourceId: p.id,
    locationId: p.location_id,
    documentDate: p.paid_on,
    build: () => {
      if (p.owed === null) throw new UnbalancedRuleError('payroll_payment', 'the pay period no longer exists');
      if (p.owed.totalMinor !== BigInt(p.amount_minor)) {
        throw new UnbalancedRuleError(
          'payroll_payment',
          `the payment recorded ${p.amount_minor} but the pay period owes ${p.owed.totalMinor} for ${p.liability}`,
        );
      }
      return payrollPaymentEntry({
        paymentId: p.id, paidOn: p.paid_on, payingLocationId: p.location_id,
        paidFrom: p.paid_from, liability: p.liability, owed: p.owed.owed,
      });
    },
  }));
  return postEach(runner, opts, docs, async (d, result) => {
    if (result.status !== 'posted' && result.status !== 'duplicate') return;
    const p = rows.find((x) => x.id === d.sourceId);
    if (p === undefined || p.liability !== 'NET_PAY') return;
    await runner.withTenant(opts.tenantId, async (tx) => {
      await tx.query(
        `update app.pay_period
            set status = 'paid', paid_at = coalesce(paid_at, transaction_timestamp()), updated_at = transaction_timestamp()
          where id = $1 and status = 'posted'`,
        [p.pay_period_id],
      );
    });
  });
}

// ---------------------------------------------------------------------------
// Tax settlements → clear output and input tax, Cr the account paid from
// ---------------------------------------------------------------------------

/** Posts exactly the per-location amounts the settlement recorded. */
export async function sweepTaxSettlements(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { rows, lines } = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<{ id: string; paid_on: string; paid_from: PaidFrom; paid_minor: string; location_id: string }>(
      `select t.id, t.paid_on::text, t.paid_from, t.paid_minor::text, t.location_id
         from app.tax_settlement t where ${UNPOSTED('t')}
        order by t.through_date, t.id limit $1`,
      [opts.limit ?? 500],
    );
    const ids = r.rows.map((x) => x.id);
    if (ids.length === 0) return { rows: r.rows, lines: [] };
    const l = await tx.query<{ tax_settlement_id: string; location_id: string; output_minor: string; input_minor: string }>(
      `select tax_settlement_id, location_id, output_minor::text, input_minor::text
         from app.tax_settlement_line where tax_settlement_id = any($1::uuid[])
        order by tax_settlement_id, location_id`,
      [ids],
    );
    return { rows: r.rows, lines: l.rows };
  });
  const by = groupBy(lines, (x) => x.tax_settlement_id);
  return postEach(runner, opts, rows.map((t) => ({
    sourceKind: 'tax_settlement',
    sourceId: t.id,
    locationId: t.location_id,
    documentDate: t.paid_on,
    build: () => taxSettlementEntry({
      settlementId: t.id,
      paidOn: t.paid_on,
      payingLocationId: t.location_id,
      paidFrom: t.paid_from,
      paidMinor: BigInt(t.paid_minor),
      parts: (by.get(t.id) ?? []).map((x) => ({
        locationId: x.location_id, outputMinor: BigInt(x.output_minor), inputMinor: BigInt(x.input_minor),
      })),
    }),
  })));
}

// ---------------------------------------------------------------------------
// Credit-loss allowance runs → the movement to what the rates require
// ---------------------------------------------------------------------------

export async function sweepCreditLossAllowance(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const rows = await runner.withTenant(opts.tenantId, async (tx) =>
    (await tx.query<{ id: string; as_at: string; location_id: string; delta_minor: string }>(
      `select c.id, c.as_at::text, c.location_id, c.delta_minor::text
         from app.credit_loss_allowance_run c where ${UNPOSTED('c')}
        order by c.as_at, c.id limit $1`,
      [opts.limit ?? 500],
    )).rows,
  );
  return postEach(runner, opts, rows.map((c) => ({
    sourceKind: 'credit_loss_allowance',
    sourceId: c.id,
    locationId: c.location_id,
    documentDate: c.as_at,
    build: () => creditLossAllowanceEntry({
      runId: c.id, asAt: c.as_at, locationId: c.location_id, deltaMinor: BigInt(c.delta_minor),
    }),
  })));
}

// ---------------------------------------------------------------------------
// Supplier invoices → clear GRNI into trade payables
// ---------------------------------------------------------------------------

export async function sweepSupplierInvoices(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { invoices, receipts, taxes, direct } = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<{ id: string; supplier_id: string; invoice_date: string; total_minor: string; location_id: string }>(
      `select i.id, i.supplier_id, i.invoice_date::text, i.total_minor::text, i.location_id
         from app.supplier_invoice i
        -- An invoice the opening position carried (0043) is posted by it.
        where i.opening_balance_id is null and ${UNPOSTED('i')}
        order by i.invoice_date, i.id limit $1`,
      [opts.limit ?? 500],
    );
    const ids = r.rows.map((x) => x.id);
    if (ids.length === 0) return { invoices: r.rows, receipts: [], taxes: [], direct: [] };
    // What each receipt put on GRNI — its net plus the tax it captured — and
    // the deductible part it already claimed.
    const g = await tx.query<{ supplier_invoice_id: string; goods_receipt_id: string; location_id: string; grni: string; deductible: string }>(
      `select sir.supplier_invoice_id, gr.id as goods_receipt_id, gr.location_id,
              (coalesce((select sum(l.line_net_minor) from app.goods_receipt_line l
                          where l.tenant_id = gr.tenant_id and l.goods_receipt_id = gr.id), 0)
             + coalesce((select sum(t.tax_minor) from app.goods_receipt_tax_line t
                          where t.tenant_id = gr.tenant_id and t.goods_receipt_id = gr.id), 0))::text as grni,
              coalesce((select sum(t.tax_minor) from app.goods_receipt_tax_line t
                         where t.tenant_id = gr.tenant_id and t.goods_receipt_id = gr.id and t.input_deductible), 0)::text as deductible
         from app.supplier_invoice_receipt sir
         join app.goods_receipt gr on gr.tenant_id = sir.tenant_id and gr.id = sir.goods_receipt_id
        where sir.supplier_invoice_id = any($1::uuid[])
        order by sir.supplier_invoice_id, gr.id`,
      [ids],
    );
    const t = await tx.query<{ supplier_invoice_id: string; tax_code: string; tax_minor: string; input_deductible: boolean }>(
      `select supplier_invoice_id, tax_code, tax_minor::text, input_deductible
         from app.supplier_invoice_tax where supplier_invoice_id = any($1::uuid[])
        order by supplier_invoice_id, tax_code`,
      [ids],
    );
    // Direct receipts (0045): RECEIPT movements with no goods receipt, billed here.
    const sm = await tx.query<{ supplier_invoice_id: string; stock_movement_id: string }>(
      `select supplier_invoice_id, stock_movement_id from app.supplier_invoice_movement
        where supplier_invoice_id = any($1::uuid[]) order by supplier_invoice_id, stock_movement_id`,
      [ids],
    );
    const byMovement = new Map((await directReceipts(tx, { movementIds: sm.rows.map((x) => x.stock_movement_id) }))
      .map((d) => [d.movementId, d]));
    const direct = sm.rows.map((x) => ({ supplier_invoice_id: x.supplier_invoice_id, receipt: byMovement.get(x.stock_movement_id) }));
    return { invoices: r.rows, receipts: g.rows, taxes: t.rows, direct };
  });
  const receiptsBy = groupBy(receipts, (x) => x.supplier_invoice_id);
  const directBy = groupBy(direct, (x) => x.supplier_invoice_id);
  const taxesBy = groupBy(taxes, (x) => x.supplier_invoice_id);
  return postEach(runner, opts, invoices.map((i) => ({
    sourceKind: 'supplier_invoice',
    sourceId: i.id,
    locationId: i.location_id,
    documentDate: i.invoice_date,
    build: () => supplierInvoiceEntry({
      invoiceId: i.id,
      invoiceDate: i.invoice_date,
      locationId: i.location_id,
      supplierId: i.supplier_id,
      totalMinor: BigInt(i.total_minor),
      receipts: [
        ...(receiptsBy.get(i.id) ?? []).map((g) => ({
          receiptId: g.goods_receipt_id, locationId: g.location_id,
          grniMinor: BigInt(g.grni), deductibleTaxMinor: BigInt(g.deductible),
        })),
        ...(directBy.get(i.id) ?? []).map(({ receipt: d }) => {
          if (d === undefined || d.grniMinor === null) {
            throw new UnbalancedRuleError('supplier_invoice', 'a receipt on this invoice has not been valued yet');
          }
          // No tax was captured on the stock ledger: the invoice claims it all.
          return { receiptId: d.movementId, locationId: d.locationId, grniMinor: d.grniMinor, deductibleTaxMinor: 0n };
        }),
      ],
      taxes: (taxesBy.get(i.id) ?? []).map((t) => ({
        taxCode: t.tax_code, taxMinor: BigInt(t.tax_minor), inputDeductible: t.input_deductible,
      })),
    }),
  })));
}

// ---------------------------------------------------------------------------
// Landed costs → Dr INVENTORY / Cr ACCRUED_LANDED_COSTS
// ---------------------------------------------------------------------------

/** Posts the allocation the landed cost recorded, which is also what the cost basis reads. */
export async function sweepLandedCosts(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { costs, parts } = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<{ id: string; incurred_on: string; kind: 'FREIGHT' | 'DUTY' | 'CLEARING' | 'OTHER'; location_id: string }>(
      `select lc.id, lc.incurred_on::text, lc.kind, gr.location_id
         from app.landed_cost lc
         join app.goods_receipt gr on gr.tenant_id = lc.tenant_id and gr.id = lc.goods_receipt_id
        where ${UNPOSTED('lc')}
        order by lc.incurred_on, lc.id limit $1`,
      [opts.limit ?? 500],
    );
    const ids = r.rows.map((x) => x.id);
    if (ids.length === 0) return { costs: r.rows, parts: [] };
    const a = await tx.query<{
      landed_cost_id: string; goods_receipt_line_id: string; category_id: string; stock_tracking: string;
      line_net_minor: string; amount_minor: string;
    }>(
      `select a.landed_cost_id, a.goods_receipt_line_id, p.category_id, p.stock_tracking,
              l.line_net_minor::text, a.amount_minor::text
         from app.landed_cost_allocation a
         join app.goods_receipt_line l on l.tenant_id = a.tenant_id and l.id = a.goods_receipt_line_id
         join app.product p on p.tenant_id = a.tenant_id and p.id = a.product_id
        where a.landed_cost_id = any($1::uuid[])
        order by a.landed_cost_id, l.line_no`,
      [ids],
    );
    return { costs: r.rows, parts: a.rows };
  });
  const by = groupBy(parts, (x) => x.landed_cost_id);
  return postEach(runner, opts, costs.map((c) => ({
    sourceKind: 'landed_cost',
    sourceId: c.id,
    locationId: c.location_id,
    documentDate: c.incurred_on,
    build: () => landedCostEntry({
      landedCostId: c.id,
      incurredOn: c.incurred_on,
      locationId: c.location_id,
      kind: c.kind,
      parts: (by.get(c.id) ?? []).map((x) => ({
        target: {
          lineId: x.goods_receipt_line_id,
          productCategoryId: x.category_id,
          stocked: x.stock_tracking === 'STOCKED',
          netMinor: BigInt(x.line_net_minor),
        },
        amountMinor: BigInt(x.amount_minor),
      })),
    }),
  })));
}

// ---------------------------------------------------------------------------
// The opening position → stock, cash, typed lines, capital and retained earnings
// ---------------------------------------------------------------------------

/** Posts the lines the opening position snapshotted when it was recorded. */
export async function sweepOpeningBalances(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { rows, lines } = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<{ id: string; as_at: string; location_id: string; stated_capital_minor: string; retained_earnings_minor: string }>(
      `select o.id, o.as_at::text, o.location_id, o.stated_capital_minor::text, o.retained_earnings_minor::text
         from app.opening_balance o where ${UNPOSTED('o')}`,
    );
    const ids = r.rows.map((x) => x.id);
    if (ids.length === 0) return { rows: r.rows, lines: [] };
    const l = await tx.query<{
      opening_balance_id: string; kind: 'STOCK' | 'CASH' | 'TYPED' | 'RECEIVABLE' | 'PAYABLE'; account_id: string | null;
      product_category_id: string | null; location_id: string; debit_minor: string; credit_minor: string; memo: string | null;
      customer_id: string | null; supplier_id: string | null;
    }>(
      `select opening_balance_id, kind, account_id, product_category_id, location_id,
              debit_minor::text, credit_minor::text, memo, customer_id, supplier_id
         from app.opening_balance_line where opening_balance_id = any($1::uuid[])
        order by opening_balance_id, kind, location_id, id`,
      [ids],
    );
    return { rows: r.rows, lines: l.rows };
  });
  const by = groupBy(lines, (x) => x.opening_balance_id);
  return postEach(runner, opts, rows.map((o) => {
    const ls = by.get(o.id) ?? [];
    return {
      sourceKind: 'opening_balance',
      sourceId: o.id,
      locationId: o.location_id,
      documentDate: o.as_at,
      build: () => openingBalanceEntry({
        openingId: o.id,
        asAt: o.as_at,
        rootLocationId: o.location_id,
        stock: ls.filter((x) => x.kind === 'STOCK').map((x) => ({
          locationId: x.location_id,
          ...(x.product_category_id === null ? {} : { productCategoryId: x.product_category_id }),
          valueMinor: BigInt(x.debit_minor) - BigInt(x.credit_minor),
        })),
        cash: ls.filter((x) => x.kind === 'CASH').map((x) => ({
          locationId: x.location_id, accountId: x.account_id!,
          balanceMinor: BigInt(x.debit_minor) - BigInt(x.credit_minor),
        })),
        typed: ls.filter((x) => x.kind === 'TYPED').map((x) => ({
          locationId: x.location_id, accountId: x.account_id!,
          debitMinor: BigInt(x.debit_minor), creditMinor: BigInt(x.credit_minor),
          ...(x.memo === null ? {} : { memo: x.memo }),
        })),
        receivables: ls.filter((x) => x.kind === 'RECEIVABLE').map((x) => ({
          locationId: x.location_id, customerId: x.customer_id!, amountMinor: BigInt(x.debit_minor),
        })),
        payables: ls.filter((x) => x.kind === 'PAYABLE').map((x) => ({
          locationId: x.location_id, supplierId: x.supplier_id!, amountMinor: BigInt(x.credit_minor),
        })),
        statedCapitalMinor: BigInt(o.stated_capital_minor),
        retainedEarningsMinor: BigInt(o.retained_earnings_minor),
      }),
    };
  }));
}

/** Every Group B sweep, in dependency order: the opening position first. */
export async function sweepGroupB(runner: PostingRunner, opts: SweepOptions): Promise<Record<string, DocumentSweepResult>> {
  return {
    openingBalances: await sweepOpeningBalances(runner, opts),
    landedCosts: await sweepLandedCosts(runner, opts),
    supplierInvoices: await sweepSupplierInvoices(runner, opts),
    payrollPayments: await sweepPayrollPayments(runner, opts),
    taxSettlements: await sweepTaxSettlements(runner, opts),
    creditLossAllowance: await sweepCreditLossAllowance(runner, opts),
  };
}


// ===========================================================================
// GROUP C (0042) — each document posts from what it recorded
// ===========================================================================

const LIMIT = (opts: SweepOptions): number => opts.limit ?? 500;

/** Supplier payments → Dr AP_TRADE / ACCRUED_LANDED_COSTS / Cr where the money left. */
export async function sweepSupplierPayments(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { pays, allocs } = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<{ id: string; paid_on: string; paid_from: PaidFrom; amount_minor: string; location_id: string }>(
      `select p.id, p.paid_on::text, p.paid_from, p.amount_minor::text, p.location_id
         from app.supplier_payment p where ${UNPOSTED('p')} order by p.paid_on, p.id limit $1`,
      [LIMIT(opts)],
    );
    const ids = r.rows.map((x) => x.id);
    if (ids.length === 0) return { pays: r.rows, allocs: [] };
    const a = await tx.query<{
      supplier_payment_id: string; supplier_invoice_id: string | null; location_id: string; amount_minor: string; supplier_id: string | null;
    }>(
      `select a.supplier_payment_id, a.supplier_invoice_id, a.location_id, a.amount_minor::text, si.supplier_id
         from app.supplier_payment_allocation a
         left join app.supplier_invoice si on si.tenant_id = a.tenant_id and si.id = a.supplier_invoice_id
        where a.supplier_payment_id = any($1::uuid[]) order by a.supplier_payment_id, a.id`,
      [ids],
    );
    return { pays: r.rows, allocs: a.rows };
  });
  const by = groupBy(allocs, (x) => x.supplier_payment_id);
  return postEach(runner, opts, pays.map((p) => ({
    sourceKind: 'supplier_payment', sourceId: p.id, locationId: p.location_id, documentDate: p.paid_on,
    build: () => supplierPaymentEntry({
      paymentId: p.id, paidOn: p.paid_on, payingLocationId: p.location_id, paidFrom: p.paid_from,
      amountMinor: BigInt(p.amount_minor),
      allocations: (by.get(p.id) ?? []).map((a) => ({
        kind: a.supplier_invoice_id === null ? 'LANDED_COST' as const : 'INVOICE' as const,
        locationId: a.location_id, amountMinor: BigInt(a.amount_minor),
        ...(a.supplier_id === null ? {} : { supplierId: a.supplier_id }),
      })),
    }),
  })));
}

/** Debit notes → Dr AP_TRADE / Cr INPUT_TAX, INVENTORY (at weighted average once confirmed), PPV. */
export async function sweepPurchaseReturns(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const rows = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<{
      id: string; return_date: string; location_id: string; supplier_id: string; total_minor: string; invoice_location_id: string;
    }>(
      `select pr.id, pr.return_date::text, pr.location_id, pr.supplier_id, pr.total_minor::text, si.location_id as invoice_location_id
         from app.purchase_return pr
         join app.supplier_invoice si on si.tenant_id = pr.tenant_id and si.id = pr.supplier_invoice_id
        where ${UNPOSTED('pr')} order by pr.return_date, pr.id limit $1`,
      [LIMIT(opts)],
    );
    const costing = costingInForce(await latestPolicy(tx));
    const out = [];
    for (const x of r.rows) {
      const taxes = await tx.query<{ tax_code: string; tax_minor: string; input_deductible: boolean }>(
        `select tax_code, tax_minor::text, input_deductible from app.purchase_return_tax where purchase_return_id = $1 order by tax_code`,
        [x.id],
      );
      let cost: bigint | null | UnbalancedRuleError = null;
      if (costing) {
        const mv = await tx.query<{ stock_movement_id: string }>(
          `select stock_movement_id from app.purchase_return_movement where purchase_return_id = $1`, [x.id]);
        try {
          cost = await costOfMovementIds(tx, mv.rows.map((m) => m.stock_movement_id), x.return_date);
        } catch (err) {
          if (!(err instanceof UnbalancedRuleError)) throw err;
          cost = err;
        }
      }
      out.push({ ...x, taxes: taxes.rows, cost });
    }
    return out;
  });
  return postEach(runner, opts, rows.map((x) => ({
    sourceKind: 'purchase_return', sourceId: x.id, locationId: x.location_id, documentDate: x.return_date,
    build: () => {
      if (x.cost instanceof UnbalancedRuleError) throw x.cost;
      return purchaseReturnEntry({
        returnId: x.id, returnDate: x.return_date, locationId: x.location_id, invoiceLocationId: x.invoice_location_id,
        supplierId: x.supplier_id, totalMinor: BigInt(x.total_minor), inventoryCostMinor: x.cost,
        taxes: x.taxes.map((t) => ({ taxCode: t.tax_code, taxMinor: BigInt(t.tax_minor), inputDeductible: t.input_deductible })),
      });
    },
  })));
}

/** Assets bought (not those on the opening position) → Dr the class's cost account / Cr where the money left. */
export async function sweepFixedAssets(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const rows = await runner.withTenant(opts.tenantId, async (tx) =>
    (await tx.query<{
      id: string; acquired_on: string; location_id: string; cost_account_id: string; cost_minor: string;
      acquired_via: PaidFrom; paying_location_id: string;
    }>(
      `select a.id, a.acquired_on::text, a.location_id, c.cost_account_id, a.cost_minor::text, a.acquired_via, a.paying_location_id
         from app.fixed_asset a join app.fixed_asset_class c on c.tenant_id = a.tenant_id and c.id = a.class_id
        where a.acquired_via <> 'OPENING' and ${UNPOSTED('a')} order by a.acquired_on, a.id limit $1`,
      [LIMIT(opts)],
    )).rows,
  );
  return postEach(runner, opts, rows.map((a) => ({
    sourceKind: 'fixed_asset', sourceId: a.id, locationId: a.location_id, documentDate: a.acquired_on,
    build: () => fixedAssetAcquisitionEntry({
      assetId: a.id, acquiredOn: a.acquired_on, locationId: a.location_id, costAccountId: a.cost_account_id,
      costMinor: BigInt(a.cost_minor), paidFrom: a.acquired_via, payingLocationId: a.paying_location_id,
    }),
  })));
}

/** Depreciation runs → per asset, Dr the class's expense / Cr its accumulated depreciation. */
export async function sweepDepreciationRuns(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { runs, lines } = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<{ id: string; through_date: string; location_id: string }>(
      `select r.id, r.through_date::text, r.location_id from app.depreciation_run r
        where ${UNPOSTED('r')} order by r.through_date, r.id limit $1`,
      [LIMIT(opts)],
    );
    const ids = r.rows.map((x) => x.id);
    if (ids.length === 0) return { runs: r.rows, lines: [] };
    const l = await tx.query<{
      depreciation_run_id: string; fixed_asset_id: string; amount_minor: string; location_id: string;
      expense_account_id: string; accumulated_account_id: string;
    }>(
      `select d.depreciation_run_id, d.fixed_asset_id, d.amount_minor::text, a.location_id,
              c.expense_account_id, c.accumulated_account_id
         from app.depreciation_line d
         join app.fixed_asset a on a.tenant_id = d.tenant_id and a.id = d.fixed_asset_id
         join app.fixed_asset_class c on c.tenant_id = a.tenant_id and c.id = a.class_id
        where d.depreciation_run_id = any($1::uuid[]) order by d.depreciation_run_id, a.tag, a.id`,
      [ids],
    );
    return { runs: r.rows, lines: l.rows };
  });
  const by = groupBy(lines, (x) => x.depreciation_run_id);
  return postEach(runner, opts, runs.map((r) => ({
    sourceKind: 'depreciation_run', sourceId: r.id, locationId: r.location_id, documentDate: r.through_date,
    build: () => depreciationRunEntry({
      runId: r.id, throughDate: r.through_date,
      charges: (by.get(r.id) ?? []).map((l) => ({
        assetId: l.fixed_asset_id, locationId: l.location_id, expenseAccountId: l.expense_account_id,
        accumulatedAccountId: l.accumulated_account_id, amountMinor: BigInt(l.amount_minor),
      })),
    }),
  })));
}

/** Disposals → off the register at cost and accumulated depreciation; proceeds in; gain or loss. */
export async function sweepFixedAssetDisposals(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const rows = await runner.withTenant(opts.tenantId, async (tx) =>
    (await tx.query<{
      id: string; disposed_on: string; location_id: string; cost_account_id: string; accumulated_account_id: string;
      cost_minor: string; accumulated_minor: string; proceeds_minor: string; received_into: PaidFrom | null; receiving_location_id: string;
    }>(
      `select x.id, x.disposed_on::text, a.location_id, c.cost_account_id, c.accumulated_account_id,
              a.cost_minor::text, x.accumulated_minor::text, x.proceeds_minor::text, x.received_into, x.receiving_location_id
         from app.fixed_asset_disposal x
         join app.fixed_asset a on a.tenant_id = x.tenant_id and a.id = x.fixed_asset_id
         join app.fixed_asset_class c on c.tenant_id = a.tenant_id and c.id = a.class_id
        where ${UNPOSTED('x')} order by x.disposed_on, x.id limit $1`,
      [LIMIT(opts)],
    )).rows,
  );
  return postEach(runner, opts, rows.map((x) => ({
    sourceKind: 'fixed_asset_disposal', sourceId: x.id, locationId: x.location_id, documentDate: x.disposed_on,
    build: () => fixedAssetDisposalEntry({
      disposalId: x.id, disposedOn: x.disposed_on, locationId: x.location_id, costAccountId: x.cost_account_id,
      accumulatedAccountId: x.accumulated_account_id, costMinor: BigInt(x.cost_minor),
      accumulatedMinor: BigInt(x.accumulated_minor), proceedsMinor: BigInt(x.proceeds_minor),
      receivedInto: x.received_into, receivingLocationId: x.receiving_location_id,
    }),
  })));
}

/** Loans received (not those on the opening position) → Dr where it arrived / Cr LOAN_PAYABLE. */
export async function sweepLoans(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const rows = await runner.withTenant(opts.tenantId, async (tx) =>
    (await tx.query<{ id: string; received_on: string; location_id: string; received_into: PaidFrom; principal_minor: string }>(
      `select l.id, l.received_on::text, l.location_id, l.received_into, l.principal_minor::text
         from app.loan l where l.received_into <> 'OPENING' and ${UNPOSTED('l')} order by l.received_on, l.id limit $1`,
      [LIMIT(opts)],
    )).rows,
  );
  return postEach(runner, opts, rows.map((l) => ({
    sourceKind: 'loan', sourceId: l.id, locationId: l.location_id, documentDate: l.received_on,
    build: () => loanReceiptEntry({
      loanId: l.id, receivedOn: l.received_on, locationId: l.location_id, receivedInto: l.received_into,
      principalMinor: BigInt(l.principal_minor),
    }),
  })));
}

/** Loan repayments → Dr LOAN_PAYABLE, INTEREST_EXPENSE / Cr where the money left. */
export async function sweepLoanRepayments(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const rows = await runner.withTenant(opts.tenantId, async (tx) =>
    (await tx.query<{
      id: string; loan_id: string; paid_on: string; location_id: string; paid_from: PaidFrom; principal_minor: string; interest_minor: string;
    }>(
      `select r.id, r.loan_id, r.paid_on::text, r.location_id, r.paid_from, r.principal_minor::text, r.interest_minor::text
         from app.loan_repayment r where ${UNPOSTED('r')} order by r.paid_on, r.id limit $1`,
      [LIMIT(opts)],
    )).rows,
  );
  return postEach(runner, opts, rows.map((r) => ({
    sourceKind: 'loan_repayment', sourceId: r.id, locationId: r.location_id, documentDate: r.paid_on,
    build: () => loanRepaymentEntry({
      repaymentId: r.id, loanId: r.loan_id, paidOn: r.paid_on, locationId: r.location_id, paidFrom: r.paid_from,
      principalMinor: BigInt(r.principal_minor), interestMinor: BigInt(r.interest_minor),
    }),
  })));
}

/** Capital introduced, dividends declared and paid. */
export async function sweepEquityEvents(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const rows = await runner.withTenant(opts.tenantId, async (tx) =>
    (await tx.query<{ id: string; kind: EquityEventKind; occurred_on: string; location_id: string; amount_minor: string; paid_from: PaidFrom | null }>(
      `select e.id, e.kind, e.occurred_on::text, e.location_id, e.amount_minor::text, e.paid_from
         from app.equity_event e where ${UNPOSTED('e')} order by e.occurred_on, e.id limit $1`,
      [LIMIT(opts)],
    )).rows,
  );
  return postEach(runner, opts, rows.map((e) => ({
    sourceKind: 'equity_event', sourceId: e.id, locationId: e.location_id, documentDate: e.occurred_on,
    build: () => equityEventEntry({
      eventId: e.id, kind: e.kind, occurredOn: e.occurred_on, locationId: e.location_id,
      amountMinor: BigInt(e.amount_minor), paidFrom: e.paid_from,
    }),
  })));
}

/** Manual journals → their lines, as written. */
export async function sweepManualJournals(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { heads, lines } = await runner.withTenant(opts.tenantId, async (tx) => {
    const r = await tx.query<{ id: string; journal_date: string }>(
      `select j.id, j.journal_date::text from app.manual_journal j where ${UNPOSTED('j')} order by j.journal_date, j.id limit $1`,
      [LIMIT(opts)],
    );
    const ids = r.rows.map((x) => x.id);
    if (ids.length === 0) return { heads: r.rows, lines: [] };
    const l = await tx.query<{
      manual_journal_id: string; account_id: string; location_id: string; debit_minor: string; credit_minor: string; memo: string | null;
    }>(
      `select manual_journal_id, account_id, location_id, debit_minor::text, credit_minor::text, memo
         from app.manual_journal_line where manual_journal_id = any($1::uuid[]) order by manual_journal_id, line_no`,
      [ids],
    );
    return { heads: r.rows, lines: l.rows };
  });
  const by = groupBy(lines, (x) => x.manual_journal_id);
  return postEach(runner, opts, heads.map((j) => ({
    sourceKind: 'manual_journal', sourceId: j.id, locationId: by.get(j.id)?.[0]?.location_id ?? '', documentDate: j.journal_date,
    build: () => manualJournalEntry({
      journalId: j.id, journalDate: j.journal_date,
      lines: (by.get(j.id) ?? []).map((l) => ({
        accountId: l.account_id, locationId: l.location_id, debitMinor: BigInt(l.debit_minor), creditMinor: BigInt(l.credit_minor),
        ...(l.memo === null ? {} : { memo: l.memo }),
      })),
    }),
  })));
}

/** The accountant's write-down → the change, against the contra-asset. */
export async function sweepInventoryWriteDowns(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const rows = await runner.withTenant(opts.tenantId, async (tx) =>
    (await tx.query<{ id: string; as_at: string; location_id: string; delta_minor: string }>(
      `select w.id, w.as_at::text, w.location_id, w.delta_minor::text from app.inventory_write_down w
        where ${UNPOSTED('w')} order by w.as_at, w.id limit $1`,
      [LIMIT(opts)],
    )).rows,
  );
  return postEach(runner, opts, rows.map((w) => ({
    sourceKind: 'inventory_write_down', sourceId: w.id, locationId: w.location_id, documentDate: w.as_at,
    build: () => inventoryWriteDownEntry({ writeDownId: w.id, asAt: w.as_at, locationId: w.location_id, deltaMinor: BigInt(w.delta_minor) }),
  })));
}

/** The accountant's income-tax charge → the change, and payments of it. */
export async function sweepIncomeTax(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { provisions, payments } = await runner.withTenant(opts.tenantId, async (tx) => ({
    provisions: (await tx.query<{ id: string; as_at: string; location_id: string; delta_minor: string }>(
      `select p.id, p.as_at::text, p.location_id, p.delta_minor::text from app.income_tax_provision p
        where ${UNPOSTED('p')} order by p.as_at, p.id limit $1`,
      [LIMIT(opts)],
    )).rows,
    payments: (await tx.query<{ id: string; paid_on: string; location_id: string; paid_from: PaidFrom; amount_minor: string }>(
      `select p.id, p.paid_on::text, p.location_id, p.paid_from, p.amount_minor::text from app.income_tax_payment p
        where ${UNPOSTED('p')} order by p.paid_on, p.id limit $1`,
      [LIMIT(opts)],
    )).rows,
  }));
  return postEach(runner, opts, [
    ...provisions.map((p) => ({
      sourceKind: 'income_tax_provision', sourceId: p.id, locationId: p.location_id, documentDate: p.as_at,
      build: () => incomeTaxProvisionEntry({ provisionId: p.id, asAt: p.as_at, locationId: p.location_id, deltaMinor: BigInt(p.delta_minor) }),
    })),
    ...payments.map((p) => ({
      sourceKind: 'income_tax_payment', sourceId: p.id, locationId: p.location_id, documentDate: p.paid_on,
      build: () => incomeTaxPaymentEntry({
        paymentId: p.id, paidOn: p.paid_on, locationId: p.location_id, paidFrom: p.paid_from, amountMinor: BigInt(p.amount_minor),
      }),
    })),
  ]);
}

/** Every Group C sweep, in an order where nothing waits on a later one. */
export async function sweepGroupC(runner: PostingRunner, opts: SweepOptions): Promise<Record<string, DocumentSweepResult>> {
  return {
    equityEvents: await sweepEquityEvents(runner, opts),
    loans: await sweepLoans(runner, opts),
    loanRepayments: await sweepLoanRepayments(runner, opts),
    fixedAssets: await sweepFixedAssets(runner, opts),
    depreciationRuns: await sweepDepreciationRuns(runner, opts),
    fixedAssetDisposals: await sweepFixedAssetDisposals(runner, opts),
    supplierPayments: await sweepSupplierPayments(runner, opts),
    purchaseReturns: await sweepPurchaseReturns(runner, opts),
    manualJournals: await sweepManualJournals(runner, opts),
    inventoryWriteDowns: await sweepInventoryWriteDowns(runner, opts),
    incomeTax: await sweepIncomeTax(runner, opts),
  };
}

// ===========================================================================
// GROUP A LEFTOVERS (0043) — stock adjustments and transfers
// ===========================================================================
//
// Both value stock, so both WAIT for the accountant's costing decision (Q16)
// exactly as a sale's cost of goods does: until the method is confirmed the
// worklist is empty, the movements stay unposted, and they post at their own
// dates' averages the first time the sweep runs after it is. Valuing them at
// an unconfirmed method would put figures in the books nobody signed off.

/** The stock-ledger kinds that are adjustments to what is physically there. */
export const ADJUSTMENT_MOVEMENT_KINDS = ['COUNT_ADJUST', 'WRITE_OFF', 'CORRECTION'] as const;

interface MovementRow {
  id: string; location_id: string; business_date: string; product_id: string; qty_delta: string; qty_scale: number;
  unit_cost_e4: string | null; reason_code: string; category_id: string | null; source_kind: string;
}

async function unpostedMovements(
  tx: Queryable, kinds: readonly string[], limit: number, extra = 'true',
): Promise<MovementRow[]> {
  return (await tx.query<MovementRow>(
    `select m.id, m.location_id, m.business_date::text, m.product_id, m.qty_delta::text, m.qty_scale,
            m.unit_cost_e4::text, r.code as reason_code, p.category_id, m.source_kind
       from app.stock_movement m
       join app.product p on p.tenant_id = m.tenant_id and p.id = m.product_id
       join app.movement_reason r on r.tenant_id = m.tenant_id and r.id = m.reason_id
      where m.source_kind = any($2::text[]) and ${UNPOSTED('m')} and (${extra})
      order by m.business_date, m.id limit $1`,
    [limit, kinds],
  )).rows;
}

async function valued(
  tx: Queryable, m: MovementRow, rule: string,
): Promise<bigint | UnbalancedRuleError> {
  try {
    return await valueOfMovement(tx, {
      id: m.id, productId: m.product_id, qtyDelta: BigInt(m.qty_delta), qtyScale: m.qty_scale,
      unitCostE4: m.unit_cost_e4 === null ? null : BigInt(m.unit_cost_e4), businessDate: m.business_date,
      sourceKind: m.source_kind,
    }, rule);
  } catch (err) {
    if (!(err instanceof UnbalancedRuleError)) throw err;
    return err;
  }
}

/**
 * Count adjustments, write-offs and corrections → rules 7 / 7b:
 * a shortage is Dr STOCK_ADJ / Cr INVENTORY, an overage the reverse. The
 * tenant's reason code rides on the line as its memo; it is never branched on.
 *
 * A movement worth nothing (free goods, counted at a zero average) has no
 * ledger consequence and is not posted.
 */
export async function sweepStockAdjustments(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const rows = await runner.withTenant(opts.tenantId, async (tx) => {
    if (!costingInForce(await latestPolicy(tx))) return [];
    const out: { m: MovementRow; value: bigint | UnbalancedRuleError }[] = [];
    for (const m of await unpostedMovements(tx, ADJUSTMENT_MOVEMENT_KINDS, LIMIT(opts))) {
      out.push({ m, value: await valued(tx, m, 'stock_adjustment') });
    }
    return out;
  });
  return postEach(runner, opts, rows.filter((x) => x.value !== 0n).map(({ m, value }) => ({
    sourceKind: 'stock_adjustment', sourceId: m.id, locationId: m.location_id, documentDate: m.business_date,
    build: () => {
      if (value instanceof UnbalancedRuleError) throw value;
      return stockAdjustmentEntry({
        movementId: m.id, businessDate: m.business_date, locationId: m.location_id, reasonCode: m.reason_code,
        valueMinor: value, ...(m.category_id === null ? {} : { productCategoryId: m.category_id }),
      });
    },
  })));
}

/**
 * Each half of a transfer → `transferHalfEntry`, through the head office's
 * in-transit account. The despatch is valued at the SENDER's average; the
 * receipt at the cost it was received at if one was stated, otherwise at the
 * network average — the receiving outlet may never have bought the product.
 */
export async function sweepStockTransfers(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { rows, root } = await runner.withTenant(opts.tenantId, async (tx) => {
    if (!costingInForce(await latestPolicy(tx))) return { rows: [], root: null };
    const out: { m: MovementRow; value: bigint | UnbalancedRuleError }[] = [];
    for (const m of await unpostedMovements(tx, ['TRANSFER_OUT', 'TRANSFER_IN'], LIMIT(opts))) {
      out.push({ m, value: await valued(tx, m, 'stock_transfer') });
    }
    return { rows: out, root: await rootLocation(tx) };
  });
  return postEach(runner, opts, rows.filter((x) => x.value !== 0n).map(({ m, value }) => ({
    sourceKind: 'stock_transfer', sourceId: m.id, locationId: m.location_id, documentDate: m.business_date,
    build: () => {
      if (value instanceof UnbalancedRuleError) throw value;
      if (root === null) {
        throw new UnbalancedRuleError('stock_transfer', 'there is no single head-office location to hold stock in transit');
      }
      return transferHalfEntry({
        movementId: m.id, businessDate: m.business_date, direction: m.source_kind === 'TRANSFER_OUT' ? 'OUT' : 'IN',
        locationId: m.location_id, rootLocationId: root, costMinor: value < 0n ? -value : value,
        ...(m.category_id === null ? {} : { productCategoryId: m.category_id }),
      });
    },
  })));
}

// ---------------------------------------------------------------------------
// Direct receipts and late opening counts (0045)
// ---------------------------------------------------------------------------
//
// Unlike adjustments, both CARRY a cost when the person stated one, and a
// stated cost needs no method decision — goods receipts and the opening
// position post at theirs the same way. Those post at once. Only an
// UNCOSTED one waits for the costing method (Q16), and then posts at the
// location's average on its date; with nothing to average it opens an
// exception. The worklist holds back the uncosted ones until then, so they
// can never crowd costed ones out of a batch.

/** RECEIPT movements with no goods receipt behind them → Dr INVENTORY / Cr GRNI. */
export async function sweepDirectReceipts(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const rows = await runner.withTenant(opts.tenantId, async (tx) => {
    const costing = costingInForce(await latestPolicy(tx));
    const out: { m: MovementRow; value: bigint | UnbalancedRuleError }[] = [];
    for (const m of await unpostedMovements(
      tx, ['RECEIPT'], LIMIT(opts),
      `m.source_id is null and m.qty_delta > 0 and (m.unit_cost_e4 is not null or ${costing ? 'true' : 'false'})`,
    )) {
      out.push({ m, value: await valued(tx, m, 'direct_receipt') });
    }
    return out;
  });
  return postEach(runner, opts, rows.filter((x) => x.value !== 0n).map(({ m, value }) => ({
    sourceKind: 'direct_receipt', sourceId: m.id, locationId: m.location_id, documentDate: m.business_date,
    build: () => {
      if (value instanceof UnbalancedRuleError) throw value;
      return directReceiptEntry({
        movementId: m.id, businessDate: m.business_date, locationId: m.location_id, valueMinor: value,
        ...(m.category_id === null ? {} : { productCategoryId: m.category_id }),
      });
    },
  })));
}

/**
 * OPENING counts the opening position did not include → Dr INVENTORY /
 * Cr RETAINED_EARNINGS. Nothing is late until the position is recorded: until
 * then every count is still on its way into it.
 */
export async function sweepLateOpeningCounts(runner: PostingRunner, opts: SweepOptions): Promise<DocumentSweepResult> {
  const { rows, opening } = await runner.withTenant(opts.tenantId, async (tx) => {
    const ob = (await tx.query<{ id: string; as_at: string; location_id: string }>(
      `select id, as_at::text, location_id from app.opening_balance limit 1`,
    )).rows[0];
    if (ob === undefined) return { rows: [], opening: null };
    const costing = costingInForce(await latestPolicy(tx));
    const out: { m: MovementRow; value: bigint | UnbalancedRuleError }[] = [];
    for (const m of await unpostedMovements(
      tx, ['OPENING'], LIMIT(opts),
      `m.qty_delta > 0 and (m.unit_cost_e4 is not null or ${costing ? 'true' : 'false'})
       and not exists (select 1 from app.opening_balance_movement obm
                        where obm.tenant_id = m.tenant_id and obm.stock_movement_id = m.id)`,
    )) {
      out.push({ m, value: await valued(tx, m, 'late_opening_count') });
    }
    return { rows: out, opening: ob };
  });
  if (opening === null) return { examined: 0, posted: 0, duplicates: 0, exceptions: 0, outcomes: [] };
  return postEach(runner, opts, rows.filter((x) => x.value !== 0n).map(({ m, value }) => {
    const postedOn = m.business_date < opening.as_at ? opening.as_at : m.business_date;
    return {
      sourceKind: 'late_opening_count', sourceId: m.id, locationId: m.location_id, documentDate: postedOn,
      build: () => {
        if (value instanceof UnbalancedRuleError) throw value;
        return lateOpeningCountEntry({
          movementId: m.id, postedOn, locationId: m.location_id, rootLocationId: opening.location_id, valueMinor: value,
          ...(m.category_id === null ? {} : { productCategoryId: m.category_id }),
        });
      },
    };
  }));
}

/** Every stock-ledger sweep. Values come from the stock ledger, not from postings, so the order is immaterial. */
export async function sweepStockPostings(runner: PostingRunner, opts: SweepOptions): Promise<Record<string, DocumentSweepResult>> {
  return {
    directReceipts: await sweepDirectReceipts(runner, opts),
    lateOpeningCounts: await sweepLateOpeningCounts(runner, opts),
    stockTransfers: await sweepStockTransfers(runner, opts),
    stockAdjustments: await sweepStockAdjustments(runner, opts),
  };
}
