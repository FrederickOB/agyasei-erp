/**
 * GROUP B DERIVATIONS — what the ledger already knows, worked out so a person
 * is asked only for what it cannot know (0041).
 *
 * Every function here READS. The forms pre-fill from them, the API refuses a
 * document that disagrees with them, and the sweeps post from the snapshots
 * the documents recorded. Nothing here computes a statutory figure: the tax
 * proposal is a balance the ledger already holds, and payroll amounts are the
 * bureau's (CLAUDE.md §2.4).
 */
import { createHash } from 'node:crypto';
import { divRound, lineNetMinor } from '@erp/money';
import type { Queryable } from '../testing/harness.js';
import {
  PAYROLL_LIABILITY_ROLES,
  UnbalancedRuleError,
  depreciationToDate,
  loanCurrentPortion,
  type InvoicedReceipt,
  type LandedCostTarget,
  type PayrollLiability,
  type PayrollOwed,
  type PostingRole,
  type TaxSettlementPart,
} from './rules.js';

export const OPENING_SOURCE_KIND = 'opening_balance';
export const TAX_SETTLEMENT_SOURCE_KIND = 'tax_settlement';

/** The tenant's one root location, or null when the tree has none or several. */
export async function rootLocationId(tx: Queryable): Promise<string | null> {
  const r = await tx.query<{ id: string }>(
    `select id from app.location where parent_id is null and deleted_at is null order by id limit 2`,
  );
  return r.rows.length === 1 ? r.rows[0]!.id : null;
}

// ---------------------------------------------------------------------------
// Accounting policy
// ---------------------------------------------------------------------------

export interface BooksPolicy {
  readonly id: string;
  readonly costingMethod: 'WEIGHTED_AVERAGE' | null;
  readonly landedCostAllocation: 'BY_VALUE' | null;
  readonly creditLossBandDays: readonly number[] | null;
  readonly creditLossRatesBp: readonly number[] | null;
  readonly setBy: string;
  readonly note: string | null;
  readonly confirmedBy: string | null;
  readonly confirmedAt: string | null;
  readonly createdAt: string;
}

/** The latest policy row — the policy. Null before anyone has proposed one. */
export async function latestPolicy(tx: Queryable): Promise<BooksPolicy | null> {
  const r = await tx.query<{
    id: string; costing_method: 'WEIGHTED_AVERAGE' | null; landed_cost_allocation: 'BY_VALUE' | null;
    credit_loss_band_days: number[] | null; credit_loss_rates_bp: number[] | null; // lint-money-ignore — day counts and basis points, not minor units
    set_by: string; note: string | null; confirmed_by: string | null; confirmed_at: string | null; created_at: string;
  }>(
    `select id, costing_method, landed_cost_allocation, credit_loss_band_days, credit_loss_rates_bp,
            set_by, note, confirmed_by, confirmed_at::text, created_at::text
       from app.books_policy order by created_at desc, id desc limit 1`,
  );
  const p = r.rows[0];
  if (p === undefined) return null;
  return {
    id: p.id,
    costingMethod: p.costing_method,
    landedCostAllocation: p.landed_cost_allocation,
    creditLossBandDays: p.credit_loss_band_days?.map(Number) ?? null,
    creditLossRatesBp: p.credit_loss_rates_bp?.map(Number) ?? null,
    setBy: p.set_by,
    note: p.note,
    confirmedBy: p.confirmed_by,
    confirmedAt: p.confirmed_at,
    createdAt: p.created_at,
  };
}

/** Costing relieves stock at cost only once the accountant has CONFIRMED the method (Q16). */
export function costingInForce(p: BooksPolicy | null): boolean {
  return p !== null && p.confirmedAt !== null && p.costingMethod === 'WEIGHTED_AVERAGE';
}

// ---------------------------------------------------------------------------
// Tax settlement proposal
// ---------------------------------------------------------------------------

export interface TaxProposal {
  readonly throughDate: string;
  readonly parts: readonly TaxSettlementPart[];
  readonly outputMinor: bigint;
  readonly inputMinor: bigint;
  readonly netMinor: bigint;
  /** The latest earlier settlement's through date; a new one must be later. */
  readonly lastThroughDate: string | null;
}

/**
 * Per location: the OUTPUT_TAX and INPUT_TAX balances on every posting dated
 * up to `throughDate`, less everything earlier settlements already cleared
 * there. The settlements' own entries are left out of the balance and their
 * recorded lines subtracted instead, so a sale that syncs late with a date
 * inside a settled range lands in the NEXT proposal rather than nowhere.
 */
export async function proposeTaxSettlement(tx: Queryable, throughDate: string): Promise<TaxProposal> {
  const r = await tx.query<{ location_id: string; output: string; input: string }>(
    `with roles as (
       select distinct posting_role, account_id from app.gl_account_mapping
        where posting_role in ('OUTPUT_TAX', 'INPUT_TAX')),
     ledger as (
       select l.location_id,
              coalesce(sum(l.credit_minor - l.debit_minor)
                         filter (where l.account_id in (select account_id from roles where posting_role = 'OUTPUT_TAX')), 0) as output,
              coalesce(sum(l.debit_minor - l.credit_minor)
                         filter (where l.account_id in (select account_id from roles where posting_role = 'INPUT_TAX')), 0) as input
         from app.journal_line l
         join app.journal_entry e on e.tenant_id = l.tenant_id and e.id = l.journal_entry_id
        where e.status = 'posted' and e.document_date <= $1::date
          and e.source_kind <> '${TAX_SETTLEMENT_SOURCE_KIND}'
          and l.account_id in (select account_id from roles)
        group by l.location_id),
     settled as (
       select location_id, sum(output_minor) as output, sum(input_minor) as input
         from app.tax_settlement_line group by location_id)
     select coalesce(g.location_id, s.location_id) as location_id,
            (coalesce(g.output, 0) - coalesce(s.output, 0))::text as output,
            (coalesce(g.input, 0) - coalesce(s.input, 0))::text as input
       from ledger g full join settled s on s.location_id = g.location_id
      order by 1`,
    [throughDate],
  );
  const parts = r.rows
    .map((x) => ({ locationId: x.location_id, outputMinor: BigInt(x.output), inputMinor: BigInt(x.input) }))
    .filter((p) => p.outputMinor !== 0n || p.inputMinor !== 0n);
  const last = await tx.query<{ through_date: string | null }>(
    `select max(through_date)::text as through_date from app.tax_settlement`,
  );
  const outputMinor = parts.reduce((a, p) => a + p.outputMinor, 0n);
  const inputMinor = parts.reduce((a, p) => a + p.inputMinor, 0n);
  return {
    throughDate,
    parts,
    outputMinor,
    inputMinor,
    netMinor: outputMinor - inputMinor,
    lastThroughDate: last.rows[0]?.through_date ?? null,
  };
}

// ---------------------------------------------------------------------------
// What a pay period owes
// ---------------------------------------------------------------------------

export interface PayPeriodOwed {
  readonly payPeriodId: string;
  readonly status: string;
  readonly endsOn: string;
  readonly owed: readonly PayrollOwed[];
  readonly totalMinor: bigint;
}

const BUREAU_COLUMN: Partial<Record<PostingRole, string>> = {
  NET_PAY_PAYABLE: 'bureau_net_pay_minor',
  EMPLOYEE_TAX_PAYABLE: 'bureau_employee_tax_minor',
  EMPLOYEE_SOCIAL_PAYABLE: 'bureau_employee_social_minor',
  EMPLOYER_SOCIAL_PAYABLE: 'bureau_employer_social_minor',
  OTHER_DEDUCTIONS_PAYABLE: 'bureau_other_deductions_minor',
};

/**
 * The bureau's figures for one liability, where the payroll journal raised
 * them: net pay per employee (it is owed to a person), each remittance per
 * location. READ, never derived from a rate (CLAUDE.md §2.4).
 */
export async function payPeriodOwed(
  tx: Queryable,
  payPeriodId: string,
  liability: PayrollLiability,
): Promise<PayPeriodOwed | null> {
  const p = await tx.query<{ status: string; ends_on: string }>(
    `select status, ends_on::text from app.pay_period where id = $1`,
    [payPeriodId],
  );
  const period = p.rows[0];
  if (period === undefined) return null;
  const owed: PayrollOwed[] = [];
  for (const role of PAYROLL_LIABILITY_ROLES[liability]) {
    const column = BUREAU_COLUMN[role];
    /* c8 ignore next */
    if (column === undefined) throw new Error(`no bureau column for ${role}`);
    const perEmployee = role === 'NET_PAY_PAYABLE';
    const r = await tx.query<{ location_id: string; employee_id: string | null; amount: string }>(
      `select location_id, ${perEmployee ? 'employee_id' : 'null::uuid as employee_id'},
              coalesce(sum(${column}), 0)::text as amount
         from app.payroll_entry where pay_period_id = $1
        group by location_id${perEmployee ? ', employee_id' : ''}
        order by location_id${perEmployee ? ', employee_id' : ''}`,
      [payPeriodId],
    );
    for (const x of r.rows) {
      const amountMinor = BigInt(x.amount);
      if (amountMinor === 0n) continue;
      owed.push({
        locationId: x.location_id,
        role,
        amountMinor,
        ...(x.employee_id === null ? {} : { employeeId: x.employee_id }),
      });
    }
  }
  return {
    payPeriodId,
    status: period.status,
    endsOn: period.ends_on,
    owed,
    totalMinor: owed.reduce((a, o) => a + o.amountMinor, 0n),
  };
}

// ---------------------------------------------------------------------------
// Ageing across every customer, for the credit-loss allowance
// ---------------------------------------------------------------------------

export interface AgeingBands {
  readonly asAt: string;
  readonly labels: readonly string[];
  /** Outstanding trade charges per band, by DAYS PAST DUE — the credit screen's basis. */
  readonly totals: readonly bigint[];
}

/** current, 1–b₁, …, the tail: `bandDays.length + 2` bands, matching the credit screen. */
export function bandLabels(bandDays: readonly number[]): string[] {
  const labels = ['current'];
  let prev = 0;
  for (const b of bandDays) {
    labels.push(`${prev + 1}-${b}`);
    prev = b;
  }
  labels.push(`${prev}+`);
  return labels;
}

/** The band index a number of days past due falls in. */
export function bandOf(daysPastDue: number, bandDays: readonly number[]): number {
  if (daysPastDue <= 0) return 0;
  for (let i = 0; i < bandDays.length; i += 1) if (daysPastDue <= bandDays[i]!) return i + 1;
  return bandDays.length + 1;
}

/**
 * Every customer's outstanding CHARGES as at a date, aged by days past due —
 * the same arithmetic as the credit screen's per-account ageing, summed over
 * the tenant. Unapplied payments belong to no band and the facility fee is a
 * separate receivable (§6.4.4); neither is aged here.
 */
export async function ageingBands(tx: Queryable, asAt: string, bandDays: readonly number[]): Promise<AgeingBands> {
  const r = await tx.query<{ outstanding: string; dpd: number }>(
    `select (c.amount_minor + coalesce((
               select sum(a.amount_minor) from app.credit_entry a
                where a.tenant_id = c.tenant_id and a.applies_to_id = c.id
                  and a.kind <> 'FEE' and a.business_date <= $1::date), 0))::text as outstanding,
            coalesce($1::date - c.due_date, 0) as dpd
       from app.credit_entry c
      where c.kind = 'CHARGE' and c.business_date <= $1::date`,
    [asAt],
  );
  const totals = bandLabels(bandDays).map(() => 0n);
  for (const x of r.rows) {
    const outstanding = BigInt(x.outstanding);
    if (outstanding <= 0n) continue;
    const i = bandOf(Number(x.dpd), bandDays);
    totals[i] = totals[i]! + outstanding;
  }
  return { asAt, labels: bandLabels(bandDays), totals };
}

/** What the allowance stands at: the latest run's requirement, or nothing. */
export async function currentAllowance(tx: Queryable): Promise<{ asAt: string | null; requiredMinor: bigint }> {
  const r = await tx.query<{ as_at: string; required_minor: string }>(
    `select as_at::text, required_minor::text from app.credit_loss_allowance_run
      order by as_at desc limit 1`,
  );
  const x = r.rows[0];
  return x === undefined ? { asAt: null, requiredMinor: 0n } : { asAt: x.as_at, requiredMinor: BigInt(x.required_minor) };
}

// ---------------------------------------------------------------------------
// Supplier invoices — what the receipts put on GRNI
// ---------------------------------------------------------------------------

export interface ReceiptForInvoice extends InvoicedReceipt {
  readonly supplierId: string;
  readonly businessDate: string;
  readonly supplierInvoiceRef: string | null;
  readonly netMinor: bigint;
  readonly taxMinor: bigint;
  /** The invoice that already billed it, if one has. */
  readonly invoicedBy: string | null;
}

/** Receipts by id, or every receipt of a supplier no invoice has billed yet. */
export async function receiptsForInvoice(
  tx: Queryable,
  q: { receiptIds: readonly string[] } | { supplierId: string },
): Promise<ReceiptForInvoice[]> {
  const byIds = 'receiptIds' in q;
  const r = await tx.query<{
    id: string; supplier_id: string; location_id: string; business_date: string; supplier_invoice_ref: string | null;
    net: string; tax: string; deductible: string; invoiced_by: string | null;
  }>(
    `select gr.id, gr.supplier_id, gr.location_id, gr.business_date::text, gr.supplier_invoice_ref,
            coalesce((select sum(l.line_net_minor) from app.goods_receipt_line l
                       where l.tenant_id = gr.tenant_id and l.goods_receipt_id = gr.id), 0)::text as net,
            coalesce((select sum(t.tax_minor) from app.goods_receipt_tax_line t
                       where t.tenant_id = gr.tenant_id and t.goods_receipt_id = gr.id), 0)::text as tax,
            coalesce((select sum(t.tax_minor) from app.goods_receipt_tax_line t
                       where t.tenant_id = gr.tenant_id and t.goods_receipt_id = gr.id and t.input_deductible), 0)::text as deductible,
            (select sir.supplier_invoice_id from app.supplier_invoice_receipt sir
              where sir.tenant_id = gr.tenant_id and sir.goods_receipt_id = gr.id) as invoiced_by
       from app.goods_receipt gr
      where ${byIds ? 'gr.id = any($1::uuid[])' : `gr.supplier_id = $1 and not exists (
              select 1 from app.supplier_invoice_receipt sir
               where sir.tenant_id = gr.tenant_id and sir.goods_receipt_id = gr.id)`}
      order by gr.business_date, gr.id`,
    [byIds ? q.receiptIds : q.supplierId],
  );
  return r.rows.map((x) => ({
    receiptId: x.id,
    supplierId: x.supplier_id,
    locationId: x.location_id,
    businessDate: x.business_date,
    supplierInvoiceRef: x.supplier_invoice_ref,
    netMinor: BigInt(x.net),
    taxMinor: BigInt(x.tax),
    grniMinor: BigInt(x.net) + BigInt(x.tax),
    deductibleTaxMinor: BigInt(x.deductible),
    invoicedBy: x.invoiced_by,
  }));
}

// ---------------------------------------------------------------------------
// Direct receipts — RECEIPT movements with no goods receipt behind them (0045)
// ---------------------------------------------------------------------------

/** A direct receipt as an invoice sees it: what it put on GRNI, where. */
export interface DirectReceipt {
  readonly movementId: string;
  readonly locationId: string;
  readonly productId: string;
  readonly businessDate: string;
  readonly qty: bigint;
  readonly qtyScale: number;
  readonly unitCostE4: bigint | null;
  /** Its GRNI: the stated cost, or what it POSTED at; null while neither exists. */
  readonly grniMinor: bigint | null;
  readonly invoicedBy: string | null;
}

/**
 * RECEIPT movements recorded straight on the stock ledger. A goods receipt's
 * movements name it (`source_id`); these name nothing.
 *
 * Their GRNI is the stated cost when there is one — the same figure their
 * posting uses, so an invoice can be matched before the sweep has run — and
 * otherwise whatever the posting credited GRNI with (the average, once
 * costing is confirmed). Until then an uncosted one cannot be billed: an
 * invoice must clear what was actually put on GRNI, never a guess at it.
 */
export async function directReceipts(
  tx: Queryable,
  q: { readonly movementIds: readonly string[] } | { readonly uninvoiced: true },
): Promise<DirectReceipt[]> {
  const byIds = 'movementIds' in q;
  const r = await tx.query<{
    id: string; location_id: string; product_id: string; business_date: string; qty: string; qty_scale: number;
    unit_cost_e4: string | null; posted: string | null; invoiced_by: string | null;
  }>(
    `select m.id, m.location_id, m.product_id, m.business_date::text, m.qty_delta::text as qty, m.qty_scale,
            m.unit_cost_e4::text,
            -- The entry is Dr INVENTORY / Cr GRNI and nothing else, so its
            -- credit side IS what it put on GRNI.
            (select sum(l.credit_minor)::text
               from app.journal_entry e
               join app.journal_line l on l.tenant_id = e.tenant_id and l.journal_entry_id = e.id
              where e.tenant_id = m.tenant_id and e.source_kind = 'direct_receipt' and e.source_id = m.id
                and e.status = 'posted' and e.reverses_entry_id is null) as posted,
            (select sim.supplier_invoice_id from app.supplier_invoice_movement sim
              where sim.tenant_id = m.tenant_id and sim.stock_movement_id = m.id) as invoiced_by
       from app.stock_movement m
      where m.source_kind = 'RECEIPT' and m.source_id is null and m.qty_delta > 0
        and ${byIds ? 'm.id = any($1::uuid[])' : `not exists (
              select 1 from app.supplier_invoice_movement sim
               where sim.tenant_id = m.tenant_id and sim.stock_movement_id = m.id)`}
      order by m.business_date, m.id`,
    byIds ? [q.movementIds] : [],
  );
  return r.rows.map((x) => {
    const qty = BigInt(x.qty);
    const cost = x.unit_cost_e4 === null ? null : BigInt(x.unit_cost_e4);
    return {
      movementId: x.id, locationId: x.location_id, productId: x.product_id, businessDate: x.business_date,
      qty, qtyScale: x.qty_scale, unitCostE4: cost,
      grniMinor: cost !== null ? lineNetMinor(qty, x.qty_scale, cost, 'half-up') : x.posted === null ? null : BigInt(x.posted),
      invoicedBy: x.invoiced_by,
    };
  });
}

// ---------------------------------------------------------------------------
// Landed costs — a receipt's lines, and the freight its order already quoted
// ---------------------------------------------------------------------------

export interface LandedCostReceipt {
  readonly receiptId: string;
  readonly locationId: string;
  readonly businessDate: string;
  readonly targets: readonly (LandedCostTarget & { readonly productId: string })[];
  /** Freight quoted on the order's deliveries, less freight already landed on its receipts. */
  readonly suggestedFreightMinor: bigint;
}

export async function landedCostReceipt(tx: Queryable, receiptId: string): Promise<LandedCostReceipt | null> {
  const g = await tx.query<{ location_id: string; business_date: string; purchase_order_id: string | null }>(
    `select location_id, business_date::text, purchase_order_id from app.goods_receipt where id = $1`,
    [receiptId],
  );
  const gr = g.rows[0];
  if (gr === undefined) return null;
  const l = await tx.query<{ id: string; product_id: string; category_id: string; stock_tracking: string; line_net_minor: string }>(
    `select l.id, l.product_id, p.category_id, p.stock_tracking, l.line_net_minor::text
       from app.goods_receipt_line l
       join app.product p on p.tenant_id = l.tenant_id and p.id = l.product_id
      where l.goods_receipt_id = $1 order by l.line_no`,
    [receiptId],
  );
  let suggested = 0n;
  if (gr.purchase_order_id !== null) {
    const f = await tx.query<{ quoted: string; landed: string }>(
      `select coalesce((select sum(d.freight_cost_minor) from app.delivery d
                         where d.source_kind = 'PURCHASE_ORDER' and d.source_id = $1
                           and d.status <> 'CANCELLED' and d.deleted_at is null), 0)::text as quoted,
              coalesce((select sum(lc.amount_minor) from app.landed_cost lc
                          join app.goods_receipt r on r.tenant_id = lc.tenant_id and r.id = lc.goods_receipt_id
                         where r.purchase_order_id = $1 and lc.kind = 'FREIGHT'), 0)::text as landed`,
      [gr.purchase_order_id],
    );
    const left = BigInt(f.rows[0]!.quoted) - BigInt(f.rows[0]!.landed);
    suggested = left > 0n ? left : 0n;
  }
  return {
    receiptId,
    locationId: gr.location_id,
    businessDate: gr.business_date,
    targets: l.rows.map((x) => ({
      lineId: x.id,
      productId: x.product_id,
      productCategoryId: x.category_id,
      stocked: x.stock_tracking === 'STOCKED',
      netMinor: BigInt(x.line_net_minor),
    })),
    suggestedFreightMinor: suggested,
  };
}

// ---------------------------------------------------------------------------
// The opening position — what is derived
// ---------------------------------------------------------------------------

export interface DerivedOpening {
  readonly rootLocationId: string | null;
  readonly stock: readonly { locationId: string; productCategoryId: string; valueMinor: bigint }[];
  /** Opening stock rows with no unit cost: counted, never valued at a guess. */
  readonly uncostedStockLines: number; // lint-money-ignore — a count of stock lines, not minor units
  readonly cash: readonly { locationId: string; accountId: string; cashAccountId: string; kind: string; balanceMinor: bigint }[];
  /**
   * Every OPENING count read, costed or not (0045). Recording the position
   * snapshots them, so a count it did NOT include is known exactly and posts
   * on its own (`sweepLateOpeningCounts`).
   */
  readonly movementIds: readonly string[];
}

/**
 * Opening stock at the cost it was counted at (each movement rounded once,
 * half-up, the way the stock valuation rounds it), and each cash account's
 * stated opening balance. Receivables and payables are typed per customer
 * and per supplier (0043).
 */
export async function derivedOpening(tx: Queryable): Promise<DerivedOpening> {
  const s = await tx.query<{ id: string; location_id: string; category_id: string; qty_delta: string; qty_scale: number; unit_cost_e4: string | null }>(
    `select m.id, m.location_id, p.category_id, m.qty_delta::text, m.qty_scale, m.unit_cost_e4::text
       from app.stock_movement m
       join app.product p on p.tenant_id = m.tenant_id and p.id = m.product_id
      where m.source_kind = 'OPENING'
      order by m.location_id, p.category_id, m.id`,
  );
  const stock = new Map<string, { locationId: string; productCategoryId: string; valueMinor: bigint }>();
  let uncosted = 0;
  for (const m of s.rows) {
    if (m.unit_cost_e4 === null) {
      uncosted += 1;
      continue;
    }
    const k = `${m.location_id}|${m.category_id}`;
    const v = lineNetMinor(BigInt(m.qty_delta), m.qty_scale, BigInt(m.unit_cost_e4), 'half-up');
    const at = stock.get(k) ?? { locationId: m.location_id, productCategoryId: m.category_id, valueMinor: 0n };
    at.valueMinor += v;
    stock.set(k, at);
  }
  const c = await tx.query<{ id: string; account_id: string; location_id: string; kind: string; opening_balance_minor: string }>(
    `select id, account_id, location_id, kind, opening_balance_minor::text
       from app.cash_account where is_active and opening_balance_minor <> 0
      order by location_id, id`,
  );
  return {
    rootLocationId: await rootLocationId(tx),
    movementIds: s.rows.map((m) => m.id),
    stock: [...stock.values()].filter((x) => x.valueMinor !== 0n),
    uncostedStockLines: uncosted,
    cash: c.rows.map((x) => ({
      locationId: x.location_id,
      accountId: x.account_id,
      cashAccountId: x.id,
      kind: x.kind,
      balanceMinor: BigInt(x.opening_balance_minor),
    })),
  };
}

// ---------------------------------------------------------------------------
// Cost of goods sold — weighted average, as at the sale
// ---------------------------------------------------------------------------

/**
 * What stock leaving through `sourceKind`/`sourceId` cost, at the moving
 * weighted average of each (location, product)'s COSTED INBOUND movements
 * dated on or before `asAt`, plus the landed costs allocated to them (0041).
 * Stock SENT to the location with no cost stated counts too, at the value
 * its transfer posted at (`transferInValues`) — otherwise an outlet stocked
 * only by transfers could never cost a sale.
 * One rational per product, rounded once half-up (ADR-0004), the formula the
 * management P&L already uses (apps/api cost-basis.ts):
 *
 *   cost = (Σ qty_in × cost_e4 + (landed + transferred) × 10^(scale+4)) × qty
 *          / ((Σ qty_in + qty_transferred) × 10^(scale+4))
 *
 * A product with no costed receipt behind it REFUSES, naming it: a zero cost
 * would overstate margin, and a stated catalogue cost is an estimate the
 * ledger should not quietly adopt.
 */
export async function costOfMovements(
  tx: Queryable,
  sourceKind: 'SALE' | 'SALE_RETURN',
  sourceId: string,
  asAt: string,
): Promise<bigint> {
  return costOfIssued(
    tx,
    'source_kind = $1 and source_id = $2',
    [sourceKind, sourceId],
    asAt,
    sourceKind === 'SALE' ? 'sale' : 'sale_return',
    'cost of sale',
  );
}

/**
 * The same weighted average for named movements — a debit note's
 * RETURN_TO_SUPPLIER movements (0042), which carry no source document.
 */
export async function costOfMovementIds(tx: Queryable, movementIds: readonly string[], asAt: string): Promise<bigint> {
  if (movementIds.length === 0) return 0n;
  return costOfIssued(tx, 'id = any($1::uuid[])', [movementIds], asAt, 'purchase_return', 'cost');
}

// ---------------------------------------------------------------------------
// A transfer received with no cost stated
// ---------------------------------------------------------------------------

/**
 * What a TRANSFER_IN with no unit cost is worth, and how much it brought in.
 *
 * The stock ledger does not link a transfer's two halves, so the receiving
 * end cannot know what the stock cost where it left. It is worth the NETWORK
 * average as at its date: every location's costed purchases and opening
 * counts of the product, with the landed costs allocated to them. A costed
 * TRANSFER_IN is left out of that pool — those units were already counted
 * where they were bought — which also means the value never depends on
 * another transfer's.
 *
 * ONE definition, used three ways, so they can never disagree:
 *   · the transfer's own posting (`valueOfMovement`, Dr Inventory there);
 *   · the receiving location's weighted average, which therefore includes
 *     stock it was sent — an outlet stocked only by transfers can cost its
 *     sales (`costOfIssued`);
 *   · the management cost basis in the reports (apps/api cost-basis.ts).
 *
 * `valueMinor` is null when no location has ever costed the product by then:
 * such a transfer is valued nowhere, never at zero.
 *
 * Rounded once per movement, half-up (ADR-0004). Filters narrow the set;
 * none of them is a tenant predicate — RLS scopes every row.
 */
export interface TransferInValue {
  readonly movementId: string;
  readonly locationId: string;
  readonly productId: string;
  readonly businessDate: string;
  readonly qty: bigint;
  readonly qtyScale: number;
  readonly valueMinor: bigint | null;
}

export async function transferInValues(
  tx: Queryable,
  q: {
    readonly movementIds?: readonly string[];
    readonly locationIds?: readonly string[];
    readonly productIds?: readonly string[];
    /** Only transfers dated on or before this. */
    readonly upTo?: string;
  },
): Promise<TransferInValue[]> {
  const r = await tx.query<{
    id: string; location_id: string; product_id: string; business_date: string; qty: string; qty_scale: number;
    in_qty: string; in_cost_e4: string; landed: string;
  }>(
    `select t.id, t.location_id, t.product_id, t.business_date::text, t.qty_delta::text as qty, t.qty_scale,
            n.in_qty, n.in_cost_e4, l.landed
       from app.stock_movement t
       cross join lateral (
         select coalesce(sum(m.qty_delta), 0)::text as in_qty,
                coalesce(sum(m.qty_delta::numeric * m.unit_cost_e4::numeric), 0)::text as in_cost_e4
           from app.stock_movement m
          where m.tenant_id = t.tenant_id and m.product_id = t.product_id
            and m.qty_delta > 0 and m.unit_cost_e4 is not null
            and m.source_kind <> 'TRANSFER_IN' and m.business_date <= t.business_date) n
       cross join lateral (
         select coalesce(sum(a.amount_minor), 0)::text as landed
           from app.landed_cost_allocation a
           join app.landed_cost lc on lc.tenant_id = a.tenant_id and lc.id = a.landed_cost_id
          where a.tenant_id = t.tenant_id and a.product_id = t.product_id and lc.incurred_on <= t.business_date) l
      where t.source_kind = 'TRANSFER_IN' and t.unit_cost_e4 is null and t.qty_delta > 0
        and ($1::uuid[] is null or t.id = any($1::uuid[]))
        and ($2::uuid[] is null or t.location_id = any($2::uuid[]))
        and ($3::uuid[] is null or t.product_id = any($3::uuid[]))
        and ($4::date is null or t.business_date <= $4::date)
      order by t.location_id, t.product_id, t.business_date, t.id`,
    [q.movementIds ?? null, q.locationIds ?? null, q.productIds ?? null, q.upTo ?? null],
  );
  return r.rows.map((x) => {
    const qty = BigInt(x.qty);
    const inQty = BigInt(x.in_qty);
    const unit = 10n ** BigInt(x.qty_scale + 4);
    return {
      movementId: x.id, locationId: x.location_id, productId: x.product_id, businessDate: x.business_date,
      qty, qtyScale: x.qty_scale,
      valueMinor: inQty <= 0n
        ? null
        : divRound((BigInt(x.in_cost_e4) + BigInt(x.landed) * unit) * qty, inQty * unit, 'half-up'),
    };
  });
}

/**
 * What ONE stock movement is worth, signed with its quantity (0043) — for a
 * count adjustment, a write-off, a correction, or one half of a transfer.
 *
 *   · Stock arriving WITH a stated unit cost is worth that cost: the same
 *     cost is what the moving average already counts it at.
 *   · A transfer arriving with NO cost is worth the network average
 *     (`transferInValues`) — the receiving outlet may never have bought the
 *     product itself, and that same value is what its average then counts.
 *   · Anything else is worth the location's moving weighted average as at
 *     its date, exactly as a sale's cost is (`costOfMovements`).
 *
 * A product with nothing to average REFUSES, as a sale's cost does.
 */
export async function valueOfMovement(
  tx: Queryable,
  m: {
    readonly id: string; readonly productId: string; readonly qtyDelta: bigint; readonly qtyScale: number;
    readonly unitCostE4: bigint | null; readonly businessDate: string; readonly sourceKind: string;
  },
  rule: string,
): Promise<bigint> {
  if (m.qtyDelta === 0n) return 0n;
  if (m.qtyDelta > 0n && m.unitCostE4 !== null) {
    return lineNetMinor(m.qtyDelta, m.qtyScale, m.unitCostE4, 'half-up');
  }
  if (m.qtyDelta > 0n && m.sourceKind === 'TRANSFER_IN') {
    const v = (await transferInValues(tx, { movementIds: [m.id] }))[0]?.valueMinor ?? null;
    if (v === null) {
      throw new UnbalancedRuleError(
        rule,
        `product ${m.productId} has no costed receipt or opening count at any location on or before ${m.businessDate}, so its value is unknown`,
      );
    }
    return v;
  }
  const sign = m.qtyDelta < 0n ? -1n : 1n;
  return sign * (await costOfIssued(tx, 'id = any($1::uuid[])', [[m.id]], m.businessDate, rule, 'value'));
}

async function costOfIssued(
  tx: Queryable,
  where: string,
  params: unknown[],
  asAt: string,
  rule: string,
  what: string,
): Promise<bigint> {
  const n = params.length;
  const r = await tx.query<{
    location_id: string; product_id: string; qty: string; qty_scale: number;
    in_qty: string; in_cost_e4: string; landed: string;
  }>(
    `with issued as (
       select location_id, product_id, abs(sum(qty_delta))::bigint as qty, max(qty_scale) as qty_scale
         from app.stock_movement where ${where}
        group by location_id, product_id)
     select i.location_id, i.product_id, i.qty::text, i.qty_scale,
            coalesce((select sum(m.qty_delta) from app.stock_movement m
                       where m.location_id = i.location_id and m.product_id = i.product_id
                         and m.qty_delta > 0 and m.unit_cost_e4 is not null
                         and m.business_date <= $${n + 1}::date), 0)::text as in_qty,
            coalesce((select sum(m.qty_delta::numeric * m.unit_cost_e4::numeric) from app.stock_movement m
                       where m.location_id = i.location_id and m.product_id = i.product_id
                         and m.qty_delta > 0 and m.unit_cost_e4 is not null
                         and m.business_date <= $${n + 1}::date), 0)::text as in_cost_e4,
            coalesce((select sum(a.amount_minor) from app.landed_cost_allocation a
                        join app.landed_cost lc on lc.tenant_id = a.tenant_id and lc.id = a.landed_cost_id
                       where a.location_id = i.location_id and a.product_id = i.product_id
                         and lc.incurred_on <= $${n + 1}::date), 0)::text as landed
       from issued i order by i.location_id, i.product_id`,
    [...params, asAt],
  );
  // Stock the location was SENT with no cost stated counts in its average at
  // the value its own posting used (`transferInValues`).
  const sent = new Map<string, { qty: bigint; valueMinor: bigint }>();
  if (r.rows.length > 0) {
    const tv = await transferInValues(tx, {
      locationIds: [...new Set(r.rows.map((x) => x.location_id))],
      productIds: [...new Set(r.rows.map((x) => x.product_id))],
      upTo: asAt,
    });
    for (const t of tv) {
      if (t.valueMinor === null) continue;
      const k = `${t.locationId}|${t.productId}`;
      const at = sent.get(k) ?? { qty: 0n, valueMinor: 0n };
      sent.set(k, { qty: at.qty + t.qty, valueMinor: at.valueMinor + t.valueMinor });
    }
  }
  let total = 0n;
  for (const x of r.rows) {
    const qty = BigInt(x.qty);
    if (qty === 0n) continue;
    const transferred = sent.get(`${x.location_id}|${x.product_id}`) ?? { qty: 0n, valueMinor: 0n };
    const inQty = BigInt(x.in_qty) + transferred.qty;
    if (inQty <= 0n) {
      throw new UnbalancedRuleError(
        rule,
        `product ${x.product_id} has no costed receipt, opening count or valued transfer at location ${x.location_id} on or before ${asAt}, so its ${what} is unknown`,
      );
    }
    const unit = 10n ** BigInt(x.qty_scale + 4);
    const numerator = (BigInt(x.in_cost_e4) + (BigInt(x.landed) + transferred.valueMinor) * unit) * qty;
    total += divRound(numerator, inQty * unit, 'half-up');
  }
  return total;
}

// ---------------------------------------------------------------------------
// The chart, fingerprinted for the accountant's approval
// ---------------------------------------------------------------------------

export interface ChartFingerprint {
  readonly fingerprint: string;
  readonly accountCount: number;
  readonly mappingCount: number;
}

/**
 * sha256 over the accounts and mappings, in a fixed order and a fixed shape.
 * An approval records this; any later change to an account's code, name,
 * type, presentation line or status, or to any mapping, makes the approval
 * visibly STALE rather than silently carried over a chart nobody approved.
 */
export async function chartFingerprint(tx: Queryable): Promise<ChartFingerprint> {
  const a = await tx.query<Record<string, unknown>>(
    `select a.code, a.name, a.account_type, a.control_account_kind, a.report_line_key,
            a.is_postable, a.is_active, a.closed_at::text as closed_at, p.code as parent_code
       from app.gl_account a
       left join app.gl_account p on p.tenant_id = a.tenant_id and p.id = a.parent_account_id
      order by a.code`,
  );
  const m = await tx.query<Record<string, unknown>>(
    `select m.posting_role, m.scope_kind, m.scope_id, a.code as account_code,
            m.effective_from::text as effective_from, m.effective_to::text as effective_to
       from app.gl_account_mapping m
       join app.gl_account a on a.tenant_id = m.tenant_id and a.id = m.account_id
      order by m.posting_role, m.scope_kind, m.scope_key, m.effective_from`,
  );
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ v: 1, accounts: a.rows, mappings: m.rows }))
    .digest('hex');
  return { fingerprint, accountCount: a.rows.length, mappingCount: m.rows.length };
}

export interface ChartApprovalState {
  readonly current: ChartFingerprint;
  readonly approval: {
    readonly id: string; readonly approverName: string; readonly qualification: string;
    readonly fingerprint: string; readonly approvedAt: string; readonly note: string | null;
  } | null;
  /** none: never approved · approved: matches · stale: the chart changed since. */
  readonly status: 'none' | 'approved' | 'stale';
}

export async function chartApprovalState(tx: Queryable): Promise<ChartApprovalState> {
  const current = await chartFingerprint(tx);
  const r = await tx.query<{ id: string; approver_name: string; qualification: string; fingerprint: string; created_at: string; note: string | null }>(
    `select id, approver_name, qualification, fingerprint, created_at::text, note
       from app.chart_approval order by created_at desc, id desc limit 1`,
  );
  const x = r.rows[0];
  if (x === undefined) return { current, approval: null, status: 'none' };
  return {
    current,
    approval: {
      id: x.id, approverName: x.approver_name, qualification: x.qualification,
      fingerprint: x.fingerprint, approvedAt: x.created_at, note: x.note,
    },
    status: x.fingerprint === current.fingerprint ? 'approved' : 'stale',
  };
}


// ===========================================================================
// GROUP C (0042)
// ===========================================================================

/** What is still owed on each supplier invoice: total less payments and debit notes. */
export interface OpenInvoice {
  readonly invoiceId: string;
  readonly supplierId: string;
  readonly invoiceRef: string;
  readonly invoiceDate: string;
  readonly dueDate: string;
  readonly locationId: string;
  readonly totalMinor: bigint;
  readonly outstandingMinor: bigint;
}

export async function openInvoices(
  tx: Queryable,
  q: { supplierId: string } | { invoiceIds: readonly string[] },
): Promise<OpenInvoice[]> {
  const bySupplier = 'supplierId' in q;
  const r = await tx.query<{
    id: string; supplier_id: string; invoice_ref: string; invoice_date: string; due_date: string;
    location_id: string; total: string; outstanding: string;
  }>(
    `select si.id, si.supplier_id, si.invoice_ref, si.invoice_date::text, si.due_date::text, si.location_id,
            si.total_minor::text as total,
            (si.total_minor
              - coalesce((select sum(a.amount_minor) from app.supplier_payment_allocation a
                           where a.tenant_id = si.tenant_id and a.supplier_invoice_id = si.id), 0)
              - coalesce((select sum(pr.total_minor) from app.purchase_return pr
                           where pr.tenant_id = si.tenant_id and pr.supplier_invoice_id = si.id), 0))::text as outstanding
       from app.supplier_invoice si
      where ${bySupplier ? 'si.supplier_id = $1' : 'si.id = any($1::uuid[])'}
      order by si.due_date, si.invoice_date, si.id`,
    [bySupplier ? q.supplierId : q.invoiceIds],
  );
  return r.rows
    .map((x) => ({
      invoiceId: x.id, supplierId: x.supplier_id, invoiceRef: x.invoice_ref, invoiceDate: x.invoice_date,
      dueDate: x.due_date, locationId: x.location_id, totalMinor: BigInt(x.total), outstandingMinor: BigInt(x.outstanding),
    }))
    .filter((x) => !bySupplier || x.outstandingMinor > 0n);
}

/** Landed costs not yet fully paid, where the goods arrived. */
export interface OpenLandedCost {
  readonly landedCostId: string;
  readonly kind: string;
  readonly payee: string | null;
  readonly reference: string | null;
  readonly incurredOn: string;
  readonly locationId: string;
  readonly amountMinor: bigint;
  readonly outstandingMinor: bigint;
}

export async function openLandedCosts(tx: Queryable, ids?: readonly string[]): Promise<OpenLandedCost[]> {
  const r = await tx.query<{
    id: string; kind: string; payee: string | null; reference: string | null; incurred_on: string;
    location_id: string; amount: string; outstanding: string;
  }>(
    `select lc.id, lc.kind, lc.payee, lc.reference, lc.incurred_on::text, gr.location_id,
            lc.amount_minor::text as amount,
            (lc.amount_minor - coalesce((select sum(a.amount_minor) from app.supplier_payment_allocation a
                                          where a.tenant_id = lc.tenant_id and a.landed_cost_id = lc.id), 0))::text as outstanding
       from app.landed_cost lc
       join app.goods_receipt gr on gr.tenant_id = lc.tenant_id and gr.id = lc.goods_receipt_id
      ${ids === undefined ? '' : 'where lc.id = any($1::uuid[])'}
      order by lc.incurred_on, lc.id`,
    ids === undefined ? [] : [ids],
  );
  return r.rows
    .map((x) => ({
      landedCostId: x.id, kind: x.kind, payee: x.payee, reference: x.reference, incurredOn: x.incurred_on,
      locationId: x.location_id, amountMinor: BigInt(x.amount), outstandingMinor: BigInt(x.outstanding),
    }))
    .filter((x) => ids !== undefined || x.outstandingMinor > 0n);
}

/** RETURN_TO_SUPPLIER movements no debit note has credited yet. */
export interface UncreditedReturn {
  readonly movementId: string;
  readonly locationId: string;
  readonly productId: string;
  readonly productName: string;
  readonly qtyDelta: bigint;
  readonly qtyScale: number;
  readonly businessDate: string;
}

export async function uncreditedReturns(tx: Queryable, ids?: readonly string[]): Promise<UncreditedReturn[]> {
  const r = await tx.query<{
    id: string; location_id: string; product_id: string; name: string; qty_delta: string; qty_scale: number; business_date: string;
  }>(
    `select m.id, m.location_id, m.product_id, p.name, m.qty_delta::text, m.qty_scale, m.business_date::text
       from app.stock_movement m
       join app.product p on p.tenant_id = m.tenant_id and p.id = m.product_id
      where m.source_kind = 'RETURN_TO_SUPPLIER'
        and not exists (select 1 from app.purchase_return_movement prm
                         where prm.tenant_id = m.tenant_id and prm.stock_movement_id = m.id)
        ${ids === undefined ? '' : 'and m.id = any($1::uuid[])'}
      order by m.business_date, m.id`,
    ids === undefined ? [] : [ids],
  );
  return r.rows.map((x) => ({
    movementId: x.id, locationId: x.location_id, productId: x.product_id, productName: x.name,
    qtyDelta: BigInt(x.qty_delta), qtyScale: Number(x.qty_scale), businessDate: x.business_date,
  }));
}

/** A registered asset, with what the depreciation runs have charged. */
export interface RegisteredAsset {
  readonly assetId: string;
  readonly classId: string;
  readonly tag: string;
  readonly name: string;
  readonly locationId: string;
  readonly acquiredOn: string;
  readonly availableOn: string;
  readonly costMinor: bigint;
  readonly residualMinor: bigint;
  readonly usefulLifeMonths: number;
  readonly costAccountId: string;
  readonly accumulatedAccountId: string;
  readonly expenseAccountId: string;
  /** Brought in on the opening position, already depreciated before the books began. */
  readonly openingAccumulatedMinor: bigint;
  /** Accumulated depreciation to date: the opening figure plus every run's charge. */
  readonly chargedMinor: bigint;
  readonly disposedOn: string | null;
}

export async function registeredAssets(tx: Queryable, ids?: readonly string[]): Promise<RegisteredAsset[]> {
  const r = await tx.query<{
    id: string; class_id: string; tag: string; name: string; location_id: string; acquired_on: string; available_on: string;
    cost: string; residual: string; life: number; cost_account_id: string; accumulated_account_id: string;
    expense_account_id: string; charged: string; opening: string; disposed_on: string | null;
  }>(
    `select a.id, a.class_id, a.tag, a.name, a.location_id, a.acquired_on::text, a.available_on::text,
            a.cost_minor::text as cost, a.residual_minor::text as residual, a.useful_life_months as life,
            c.cost_account_id, c.accumulated_account_id, c.expense_account_id,
            a.opening_accumulated_minor::text as opening,
            (a.opening_accumulated_minor + coalesce((select sum(d.amount_minor) from app.depreciation_line d
                       where d.tenant_id = a.tenant_id and d.fixed_asset_id = a.id), 0))::text as charged,
            (select x.disposed_on::text from app.fixed_asset_disposal x
              where x.tenant_id = a.tenant_id and x.fixed_asset_id = a.id) as disposed_on
       from app.fixed_asset a
       join app.fixed_asset_class c on c.tenant_id = a.tenant_id and c.id = a.class_id
      ${ids === undefined ? '' : 'where a.id = any($1::uuid[])'}
      order by a.tag, a.id`,
    ids === undefined ? [] : [ids],
  );
  return r.rows.map((x) => ({
    assetId: x.id, classId: x.class_id, tag: x.tag, name: x.name, locationId: x.location_id,
    acquiredOn: x.acquired_on, availableOn: x.available_on, costMinor: BigInt(x.cost), residualMinor: BigInt(x.residual),
    usefulLifeMonths: Number(x.life), costAccountId: x.cost_account_id, accumulatedAccountId: x.accumulated_account_id,
    expenseAccountId: x.expense_account_id, openingAccumulatedMinor: BigInt(x.opening),
    chargedMinor: BigInt(x.charged), disposedOn: x.disposed_on,
  }));
}

/**
 * What a depreciation run through `throughDate` would charge each asset:
 * its straight-line depreciation to date less what is already accumulated
 * (the opening figure and earlier runs). An opening asset whose straight
 * line is still below what it arrived with is not charged until it passes it.
 * An asset disposed of on or before the date is not charged.
 */
export function depreciationPlan(
  assets: readonly RegisteredAsset[],
  throughDate: string,
): { asset: RegisteredAsset; amountMinor: bigint }[] {
  const out: { asset: RegisteredAsset; amountMinor: bigint }[] = [];
  for (const a of assets) {
    if (a.disposedOn !== null && a.disposedOn <= throughDate) continue;
    const due = depreciationToDate(a, throughDate) - a.chargedMinor;
    if (due > 0n) out.push({ asset: a, amountMinor: due });
  }
  return out;
}

export async function lastDepreciationRun(tx: Queryable): Promise<string | null> {
  const r = await tx.query<{ d: string }>(`select max(through_date)::text as d from app.depreciation_run`);
  return r.rows[0]?.d ?? null;
}

/** One loan: what was borrowed, repaid, and still owed; and the schedule. */
export interface LoanPosition {
  readonly loanId: string;
  readonly lender: string;
  readonly reference: string;
  readonly receivedOn: string;
  readonly principalMinor: bigint;
  readonly repaidPrincipalMinor: bigint;
  readonly interestPaidMinor: bigint;
  readonly outstandingMinor: bigint;
  readonly schedule: readonly { readonly dueOn: string; readonly principalMinor: bigint; readonly interestMinor: bigint }[];
}

export async function loanPositions(tx: Queryable, asAt?: string, ids?: readonly string[]): Promise<LoanPosition[]> {
  const loans = await tx.query<{ id: string; lender: string; reference: string; received_on: string; principal: string }>(
    `select id, lender, reference, received_on::text, principal_minor::text as principal from app.loan
      where ($1::date is null or received_on <= $1::date) ${ids === undefined ? '' : 'and id = any($2::uuid[])'}
      order by received_on, id`,
    ids === undefined ? [asAt ?? null] : [asAt ?? null, ids],
  );
  if (loans.rows.length === 0) return [];
  const loanIds = loans.rows.map((l) => l.id);
  const paid = await tx.query<{ loan_id: string; principal: string; interest: string }>(
    `select loan_id, sum(principal_minor)::text as principal, sum(interest_minor)::text as interest
       from app.loan_repayment where loan_id = any($1::uuid[]) and ($2::date is null or paid_on <= $2::date)
      group by loan_id`,
    [loanIds, asAt ?? null],
  );
  const sched = await tx.query<{ loan_id: string; due_on: string; principal: string; interest: string }>(
    `select loan_id, due_on::text, principal_minor::text as principal, interest_minor::text as interest
       from app.loan_schedule_line where loan_id = any($1::uuid[]) order by loan_id, due_on`,
    [loanIds],
  );
  const paidBy = new Map(paid.rows.map((p) => [p.loan_id, p]));
  return loans.rows.map((l) => {
    const p = paidBy.get(l.id);
    const repaid = BigInt(p?.principal ?? '0');
    return {
      loanId: l.id, lender: l.lender, reference: l.reference, receivedOn: l.received_on,
      principalMinor: BigInt(l.principal), repaidPrincipalMinor: repaid, interestPaidMinor: BigInt(p?.interest ?? '0'),
      outstandingMinor: BigInt(l.principal) - repaid,
      schedule: sched.rows.filter((x) => x.loan_id === l.id).map((x) => ({
        dueOn: x.due_on, principalMinor: BigInt(x.principal), interestMinor: BigInt(x.interest),
      })),
    };
  });
}

/** Σ over loans of the principal due within twelve months of `asAt`. */
export async function loansCurrentPortion(tx: Queryable, asAt: string): Promise<bigint> {
  let total = 0n;
  for (const l of await loanPositions(tx, asAt)) {
    total += loanCurrentPortion(l.schedule, l.repaidPrincipalMinor, l.outstandingMinor, asAt);
  }
  return total;
}

/** The write-down held at a location: the latest figure the accountant stated, or zero. */
export async function heldWriteDown(tx: Queryable, locationId: string): Promise<{ requiredMinor: bigint; asAt: string | null }> {
  const r = await tx.query<{ required_minor: string; as_at: string }>(
    `select required_minor::text, as_at::text from app.inventory_write_down
      where location_id = $1 order by as_at desc, created_at desc limit 1`,
    [locationId],
  );
  const x = r.rows[0];
  return x === undefined ? { requiredMinor: 0n, asAt: null } : { requiredMinor: BigInt(x.required_minor), asAt: x.as_at };
}

/** A fiscal year's income tax: the accountant's latest charge to date, and what was paid against it. */
export async function incomeTaxPosition(
  tx: Queryable,
  fyCode: string,
): Promise<{ chargeToDateMinor: bigint; asAt: string | null; paidMinor: bigint }> {
  const c = await tx.query<{ charge: string; as_at: string }>(
    `select charge_to_date_minor::text as charge, as_at::text from app.income_tax_provision
      where fy_code = $1 order by as_at desc, created_at desc limit 1`,
    [fyCode],
  );
  const p = await tx.query<{ paid: string }>(
    `select coalesce(sum(amount_minor), 0)::text as paid from app.income_tax_payment where fy_code = $1`,
    [fyCode],
  );
  const x = c.rows[0];
  return {
    chargeToDateMinor: x === undefined ? 0n : BigInt(x.charge),
    asAt: x?.as_at ?? null,
    paidMinor: BigInt(p.rows[0]?.paid ?? '0'),
  };
}

/** The fiscal year a date falls in, or null. */
export async function fiscalYearOf(tx: Queryable, date: string): Promise<{ code: string; startsOn: string; endsOn: string } | null> {
  const r = await tx.query<{ fy_code: string; starts_on: string; ends_on: string }>(
    `select fy_code, starts_on::text, ends_on::text from app.fiscal_year where $1::date between starts_on and ends_on`,
    [date],
  );
  const x = r.rows[0];
  return x === undefined ? null : { code: x.fy_code, startsOn: x.starts_on, endsOn: x.ends_on };
}
