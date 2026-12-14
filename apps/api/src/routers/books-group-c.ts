/**
 * BOOKS, GROUP C (0042) — the documents only a person can supply.
 *
 * Supplier payments, debit notes, the asset register (classes, assets,
 * depreciation runs, disposals), loans and their repayments, capital and
 * dividends, manual journals, and the accountant's two figures: the stock
 * write-down to realisable value and the income-tax charge.
 *
 * The shape is Group B's: a QUERY pre-fills what the system holds (open
 * invoices, returned stock, the register's straight line, what a loan still
 * owes), and a MUTATION records only what a person must add. Each mutation
 * runs its sweep at once and answers with the posting's outcome; the hourly
 * job is the backstop.
 *
 * ── WHO ───────────────────────────────────────────────────────────────────
 * Recording is `books.record`. An asset class names accounts and a useful
 * life — an accounting policy — so it is `books.policy.confirm`. A manual
 * journal, the write-down and the income-tax charge are the accountant's
 * own entries, `books.journal.post`. Every read is tenant-scoped by RLS.
 *
 * ── NEVER A RATE ──────────────────────────────────────────────────────────
 * Interest is the lender's figure, income tax is the accountant's, the
 * write-down is the accountant's. Nothing here computes a statutory amount
 * (CLAUDE.md §2.4, §2.5). Depreciation is the register's straight line over
 * the life the person set — a policy, not a statute.
 */
import { TRPCError } from '@trpc/server';
import {
  createAssetClassInput,
  depreciationPreviewInput,
  disposeFixedAssetInput,
  incomeTaxStateInput,
  manualJournalsInput,
  postManualJournalInput,
  purchaseReturnDraftInput,
  recordEquityEventInput,
  recordFixedAssetInput,
  recordIncomeTaxPaymentInput,
  recordIncomeTaxProvisionInput,
  recordInventoryWriteDownInput,
  recordLoanInput,
  recordLoanRepaymentInput,
  recordPurchaseReturnInput,
  recordSupplierPaymentInput,
  runDepreciationInput,
  supplierPaymentDraftInput,
  writeDownStateInput,
} from '@erp/contracts';
import {
  depreciationPlan,
  deterministicUuid,
  fiscalYearOf,
  heldWriteDown,
  imbalanceByLocation,
  incomeTaxPosition,
  lastDepreciationRun,
  loanCurrentPortion,
  loanPositions,
  monthEnd,
  openInvoices,
  openLandedCosts,
  registeredAssets,
  rootLocationId,
  sweepDepreciationRuns,
  sweepEquityEvents,
  sweepFixedAssetDisposals,
  sweepFixedAssets,
  sweepIncomeTax,
  sweepInventoryWriteDowns,
  sweepLoanRepayments,
  sweepLoans,
  sweepManualJournals,
  sweepPurchaseReturns,
  sweepSupplierPayments,
  uncreditedReturns,
  type LoanPosition,
  type RegisteredAsset,
} from '@erp/db';
import type { Queryable } from '../db.js';
import { runIdempotent, type JsonValue } from '../pipeline.js';
import { permissionProcedure } from '../trpc.js';
import { wire } from '../wire.js';
import { postNow, refuse, requireLocation, requireRoot } from './books-group-b.js';
import { receiptTaxes } from './receiving.js';

// ---------------------------------------------------------------------------
// Shared reads
// ---------------------------------------------------------------------------

/** Whether each document has posted: a journal entry, an open exception, or neither yet. */
async function postingStatus(tx: Queryable, sourceKind: string, ids: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  const posted = await tx.query<{ source_id: string }>(
    `select source_id from app.journal_entry where source_kind = $1 and source_id = any($2::uuid[])`,
    [sourceKind, ids],
  );
  for (const r of posted.rows) out.set(r.source_id, 'posted');
  const exc = await tx.query<{ source_id: string }>(
    `select source_id from app.posting_exception
      where source_kind = $1 and source_id = any($2::uuid[]) and resolved_at is null`,
    [sourceKind, ids],
  );
  for (const r of exc.rows) if (!out.has(r.source_id)) out.set(r.source_id, 'exception');
  for (const id of ids) if (!out.has(id)) out.set(id, 'pending');
  return out;
}

interface AccountRow {
  id: string; code: string; name: string; account_type: string; control_account_kind: string | null;
}

/** Postable, active accounts by id; anything missing is refused by name. */
async function usableAccounts(tx: Queryable, ids: readonly string[]): Promise<Map<string, AccountRow>> {
  const r = await tx.query<AccountRow>(
    `select id, code, name, account_type, control_account_kind from app.gl_account
      where id = any($1::uuid[]) and is_postable and is_active`,
    [ids],
  );
  const by = new Map(r.rows.map((a) => [a.id, a]));
  for (const id of ids) {
    if (!by.has(id)) refuse('ACCOUNT_UNUSABLE', `account ${id} does not exist, is a heading, or is inactive`);
  }
  return by;
}

async function journalAccounts(tx: Queryable): Promise<{ id: string; code: string; name: string; type: string; control: string | null }[]> {
  const r = await tx.query<AccountRow>(
    `select id, code, name, account_type, control_account_kind from app.gl_account
      where is_postable and is_active order by code`,
  );
  return r.rows.map((a) => ({
    id: a.id, code: a.code, name: a.name, type: a.account_type,
    /** A control account is kept by its own records and cannot take a manual journal. */
    control: a.control_account_kind,
  }));
}

/** The business's locations, for a form to offer. */
async function activeLocations(tx: Queryable): Promise<{ id: string; name: string }[]> {
  return (await tx.query<{ id: string; name: string }>(
    `select id, name from app.location where deleted_at is null order by name`,
  )).rows;
}

/** GL inventory less the write-down already held, by location, as at a date. */
async function stockByLocation(tx: Queryable, asAt: string): Promise<Map<string, bigint>> {
  const r = await tx.query<{ location_id: string; net: string }>(
    `select l.location_id, (sum(l.debit_minor) - sum(l.credit_minor))::text as net
       from app.journal_line l
       join app.journal_entry e on e.tenant_id = l.tenant_id and e.id = l.journal_entry_id
      where e.status = 'posted' and e.document_date <= $1::date
        and l.account_id in (select account_id from app.gl_account_mapping where posting_role = 'INVENTORY')
      group by l.location_id`,
    [asAt],
  );
  return new Map(r.rows.map((x) => [x.location_id, BigInt(x.net)]));
}

function assetWire(a: RegisteredAsset) {
  return {
    id: a.assetId, classId: a.classId, tag: a.tag, name: a.name, locationId: a.locationId,
    acquiredOn: a.acquiredOn, availableOn: a.availableOn, costMinor: wire(a.costMinor),
    residualMinor: wire(a.residualMinor), usefulLifeMonths: a.usefulLifeMonths,
    accumulatedMinor: wire(a.chargedMinor), carryingMinor: wire(a.costMinor - a.chargedMinor),
    disposedOn: a.disposedOn,
  };
}

function loanWire(l: LoanPosition, asAt: string) {
  return {
    id: l.loanId, lender: l.lender, reference: l.reference, receivedOn: l.receivedOn,
    principalMinor: wire(l.principalMinor), repaidPrincipalMinor: wire(l.repaidPrincipalMinor),
    interestPaidMinor: wire(l.interestPaidMinor), outstandingMinor: wire(l.outstandingMinor),
    currentPortionMinor: wire(loanCurrentPortion(l.schedule, l.repaidPrincipalMinor, l.outstandingMinor, asAt)),
    schedule: l.schedule.map((s) => ({ dueOn: s.dueOn, principalMinor: wire(s.principalMinor), interestMinor: wire(s.interestMinor) })),
  };
}

/** The server's calendar date (UTC) — the as-at for a view of where things stand now. */
function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Dividends declared and not yet paid. */
async function dividendsOwed(tx: Queryable): Promise<bigint> {
  const r = await tx.query<{ owed: string }>(
    `select (coalesce(sum(amount_minor) filter (where kind = 'DIVIDEND_DECLARED'), 0)
           - coalesce(sum(amount_minor) filter (where kind = 'DIVIDEND_PAID'), 0))::text as owed
       from app.equity_event`,
  );
  return BigInt(r.rows[0]?.owed ?? '0');
}

// ---------------------------------------------------------------------------
// The procedures
// ---------------------------------------------------------------------------

export const booksGroupCProcedures = {
  // ── Supplier payments ─────────────────────────────────────────────────────

  supplierPaymentDraft: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(supplierPaymentDraftInput)
    .query(async ({ ctx, input }) =>
      ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
        const suppliers = await tx.query<{ id: string; name: string; open: string }>(
          `select s.id, s.name,
                  sum(si.total_minor
                    - coalesce((select sum(a.amount_minor) from app.supplier_payment_allocation a
                                 where a.tenant_id = si.tenant_id and a.supplier_invoice_id = si.id), 0)
                    - coalesce((select sum(pr.total_minor) from app.purchase_return pr
                                 where pr.tenant_id = si.tenant_id and pr.supplier_invoice_id = si.id), 0))::text as open
             from app.supplier s
             join app.supplier_invoice si on si.tenant_id = s.tenant_id and si.supplier_id = s.id
            group by s.id, s.name
           having sum(si.total_minor
                    - coalesce((select sum(a.amount_minor) from app.supplier_payment_allocation a
                                 where a.tenant_id = si.tenant_id and a.supplier_invoice_id = si.id), 0)
                    - coalesce((select sum(pr.total_minor) from app.purchase_return pr
                                 where pr.tenant_id = si.tenant_id and pr.supplier_invoice_id = si.id), 0)) > 0
            order by s.name`,
        );
        const invoices = input.supplierId === undefined ? [] : await openInvoices(tx, { supplierId: input.supplierId });
        const landed = await openLandedCosts(tx);
        return {
          suppliers: suppliers.rows.map((s) => ({ id: s.id, name: s.name, openMinor: s.open })),
          invoices: invoices.map((i) => ({
            id: i.invoiceId, invoiceRef: i.invoiceRef, invoiceDate: i.invoiceDate, dueDate: i.dueDate,
            locationId: i.locationId, totalMinor: wire(i.totalMinor), outstandingMinor: wire(i.outstandingMinor),
          })),
          landedCosts: landed.map((l) => ({
            id: l.landedCostId, kind: l.kind, payee: l.payee, reference: l.reference, incurredOn: l.incurredOn,
            locationId: l.locationId, amountMinor: wire(l.amountMinor), outstandingMinor: wire(l.outstandingMinor),
          })),
          rootLocationId: await rootLocationId(tx),
        };
      }),
    ),

  recordSupplierPayment: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordSupplierPaymentInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'supplier_payment');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.supplier_payment', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          await requireLocation(tx, input.locationId);
          if (input.supplierId !== undefined) {
            const s = await tx.query(`select 1 from app.supplier where id = $1`, [input.supplierId]);
            if (s.rows.length === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_SUPPLIER: no such supplier' });
          }
          const invIds = input.allocations.flatMap((a) => ('invoiceId' in a ? [a.invoiceId] : []));
          const lcIds = input.allocations.flatMap((a) => ('landedCostId' in a ? [a.landedCostId] : []));
          const invoices = new Map((invIds.length === 0 ? [] : await openInvoices(tx, { invoiceIds: invIds })).map((i) => [i.invoiceId, i]));
          const landed = new Map((lcIds.length === 0 ? [] : await openLandedCosts(tx, lcIds)).map((l) => [l.landedCostId, l]));
          const rows: { n: number; invoiceId: string | null; landedCostId: string | null; locationId: string; amount: bigint }[] = [];
          let total = 0n;
          input.allocations.forEach((a, n) => {
            if ('invoiceId' in a) {
              const inv = invoices.get(a.invoiceId);
              if (inv === undefined) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_INVOICE: no such supplier invoice' });
              if (inv.supplierId !== input.supplierId) refuse('NOT_THIS_SUPPLIER', `invoice ${inv.invoiceRef} is another supplier's`);
              if (a.amountMinor > inv.outstandingMinor) {
                refuse('PAYS_MORE_THAN_OWED', `invoice ${inv.invoiceRef} has ${wire(inv.outstandingMinor)} outstanding, less than the ${wire(a.amountMinor)} allocated`);
              }
              rows.push({ n, invoiceId: inv.invoiceId, landedCostId: null, locationId: inv.locationId, amount: a.amountMinor });
            } else {
              const lc = landed.get(a.landedCostId);
              if (lc === undefined) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_LANDED_COST: no such landed cost' });
              if (a.amountMinor > lc.outstandingMinor) {
                refuse('PAYS_MORE_THAN_OWED', `the landed cost has ${wire(lc.outstandingMinor)} outstanding, less than the ${wire(a.amountMinor)} allocated`);
              }
              rows.push({ n, invoiceId: null, landedCostId: lc.landedCostId, locationId: lc.locationId, amount: a.amountMinor });
            }
            total += a.amountMinor;
          });
          return {
            response: { paymentId: id, amountMinor: wire(total) },
            apply: async (atx) => {
              await atx.query(
                `insert into app.supplier_payment
                   (tenant_id, id, write_id, hlc, supplier_id, payee, paid_on, paid_from, reference, amount_minor,
                    location_id, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.supplierId ?? null, input.payee ?? null, input.paidOn,
                  input.paidFrom, input.reference, wire(total), input.locationId, ctx.identity.userId,
                ],
              );
              for (const r of rows) {
                await atx.query(
                  `insert into app.supplier_payment_allocation
                     (tenant_id, id, write_id, hlc, supplier_payment_id, supplier_invoice_id, landed_cost_id, location_id, amount_minor)
                   values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                  [tenantId, deterministicUuid(key, 'spa', String(r.n)), key, ctx.deps.clock.next(), id, r.invoiceId, r.landedCostId, r.locationId, wire(r.amount)],
                );
              }
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepSupplierPayments, id);
      return { ...(result.response as { paymentId: string; amountMinor: string }), posting };
    }),

  // ── Debit notes ───────────────────────────────────────────────────────────

  purchaseReturnDraft: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(purchaseReturnDraftInput)
    .query(async ({ ctx, input }) =>
      ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
        const returns = await uncreditedReturns(tx);
        const invoices = input.supplierId === undefined ? [] : await openInvoices(tx, { supplierId: input.supplierId });
        const taxCodes = await tx.query<{ code: string; input_deductible: boolean }>(
          `select tc.code, tc.input_deductible from platform.tax_code tc
             join platform.tenant t on t.jurisdiction_code = tc.jurisdiction_code
            where t.id = app.current_tenant() order by tc.code`,
        );
        return {
          returns: returns.map((r) => ({
            movementId: r.movementId, locationId: r.locationId, productId: r.productId, productName: r.productName,
            qtyDelta: wire(r.qtyDelta), qtyScale: r.qtyScale, businessDate: r.businessDate,
          })),
          invoices: invoices.map((i) => ({
            id: i.invoiceId, invoiceRef: i.invoiceRef, invoiceDate: i.invoiceDate, locationId: i.locationId,
            totalMinor: wire(i.totalMinor), outstandingMinor: wire(i.outstandingMinor),
          })),
          taxCodes: taxCodes.rows.map((t) => ({ code: t.code, inputDeductible: t.input_deductible })),
        };
      }),
    ),

  recordPurchaseReturn: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordPurchaseReturnInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'purchase_return');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.purchase_return', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          await requireLocation(tx, input.locationId);
          const [inv] = await openInvoices(tx, { invoiceIds: [input.invoiceId] });
          if (inv === undefined) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_INVOICE: no such supplier invoice' });
          if (inv.supplierId !== input.supplierId) refuse('NOT_THIS_SUPPLIER', `invoice ${inv.invoiceRef} is another supplier's`);
          if (input.totalMinor > inv.outstandingMinor) {
            refuse('NOTE_EXCEEDS_INVOICE', `invoice ${inv.invoiceRef} has ${wire(inv.outstandingMinor)} outstanding; a debit note of ${wire(input.totalMinor)} would leave the supplier owing you`);
          }
          const dup = await tx.query(
            `select 1 from app.purchase_return where supplier_id = $1 and lower(note_ref) = lower($2)`,
            [input.supplierId, input.noteRef],
          );
          if (dup.rows.length > 0) refuse('NOTE_ALREADY_RECORDED', `debit note ${input.noteRef} is already recorded for this supplier`);
          const moves = await uncreditedReturns(tx, input.movementIds);
          if (moves.length !== input.movementIds.length) {
            refuse('RETURN_UNAVAILABLE', 'a movement is not a return to supplier, or a debit note already credits it');
          }
          if (moves.some((m) => m.locationId !== input.locationId)) {
            refuse('RETURNS_AT_ONE_LOCATION', 'a debit note credits goods that left one location; record one note per location');
          }
          const taxes = await receiptTaxes(tx, input.taxes);
          const deductible = taxes.filter((t) => t.inputDeductible).reduce((a, t) => a + t.taxMinor, 0n);
          if (deductible > input.totalMinor) refuse('TAX_EXCEEDS_NOTE', 'the tax on the note is more than its total');
          return {
            response: { returnId: id, totalMinor: wire(input.totalMinor) },
            apply: async (atx) => {
              await atx.query(
                `insert into app.purchase_return
                   (tenant_id, id, write_id, hlc, supplier_id, supplier_invoice_id, note_ref, return_date, total_minor,
                    location_id, recorded_by, note)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.supplierId, input.invoiceId, input.noteRef,
                  input.returnDate, wire(input.totalMinor), input.locationId, ctx.identity.userId, input.note ?? null,
                ],
              );
              for (const m of moves) {
                await atx.query(
                  `insert into app.purchase_return_movement (tenant_id, id, write_id, hlc, purchase_return_id, stock_movement_id)
                   values ($1,$2,$3,$4,$5,$6)`,
                  [tenantId, deterministicUuid(key, 'prm', m.movementId), key, ctx.deps.clock.next(), id, m.movementId],
                );
              }
              for (const t of taxes) {
                await atx.query(
                  `insert into app.purchase_return_tax
                     (tenant_id, id, write_id, hlc, purchase_return_id, tax_code, tax_minor, input_deductible)
                   values ($1,$2,$3,$4,$5,$6,$7,$8)`,
                  [tenantId, deterministicUuid(key, 'prt', t.taxCode), key, ctx.deps.clock.next(), id, t.taxCode, wire(t.taxMinor), t.inputDeductible],
                );
              }
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepPurchaseReturns, id);
      return { ...(result.response as { returnId: string; totalMinor: string }), posting };
    }),

  // ── The asset register ────────────────────────────────────────────────────

  assetRegister: permissionProcedure({ code: 'books.record', at: 'tenant' }).query(async ({ ctx }) =>
    ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
      const classes = await tx.query<{
        id: string; code: string; name: string; cost_account_id: string; accumulated_account_id: string;
        expense_account_id: string; useful_life_months: number;
      }>(
        `select id, code, name, cost_account_id, accumulated_account_id, expense_account_id, useful_life_months
           from app.fixed_asset_class order by code`,
      );
      const assets = await registeredAssets(tx);
      const status = await postingStatus(tx, 'fixed_asset', assets.map((a) => a.assetId));
      return {
        classes: classes.rows.map((c) => ({
          id: c.id, code: c.code, name: c.name, costAccountId: c.cost_account_id,
          accumulatedAccountId: c.accumulated_account_id, expenseAccountId: c.expense_account_id,
          usefulLifeMonths: Number(c.useful_life_months),
        })),
        assets: assets.map((a) => ({ ...assetWire(a), posting: status.get(a.assetId) ?? 'pending' })),
        accounts: await journalAccounts(tx),
        locations: await activeLocations(tx),
        lastRunThrough: await lastDepreciationRun(tx),
        rootLocationId: await rootLocationId(tx),
      };
    }),
  ),

  createAssetClass: permissionProcedure({ code: 'books.policy.confirm', at: 'tenant' })
    .input(createAssetClassInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'fixed_asset_class');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.fixed_asset_class', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          const acc = await usableAccounts(tx, [input.costAccountId, input.accumulatedAccountId, input.expenseAccountId]);
          const cost = acc.get(input.costAccountId)!;
          const accum = acc.get(input.accumulatedAccountId)!;
          const expense = acc.get(input.expenseAccountId)!;
          for (const a of [cost, accum, expense]) {
            if (a.control_account_kind !== null) refuse('CONTROL_ACCOUNT', `${a.code} ${a.name} is a control account, kept by its own records`);
          }
          if (cost.account_type !== 'ASSET' || accum.account_type !== 'ASSET') {
            refuse('WRONG_ACCOUNT_TYPE', 'the cost and accumulated depreciation accounts are assets');
          }
          if (expense.account_type !== 'EXPENSE') refuse('WRONG_ACCOUNT_TYPE', 'the depreciation charge is an expense account');
          const dup = await tx.query(`select 1 from app.fixed_asset_class where lower(code) = lower($1)`, [input.code]);
          if (dup.rows.length > 0) refuse('CLASS_EXISTS', `an asset class ${input.code} already exists`);
          return {
            response: { classId: id },
            apply: async (atx) => {
              await atx.query(
                `insert into app.fixed_asset_class
                   (tenant_id, id, write_id, hlc, code, name, cost_account_id, accumulated_account_id, expense_account_id,
                    useful_life_months, set_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.code, input.name, input.costAccountId,
                  input.accumulatedAccountId, input.expenseAccountId, input.usefulLifeMonths, ctx.identity.userId,
                ],
              );
            },
          };
        },
      );
      return result.response as { classId: string };
    }),

  recordFixedAsset: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordFixedAssetInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'fixed_asset');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.fixed_asset', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          await requireLocation(tx, input.locationId);
          const paying = input.payingLocationId ?? input.locationId;
          if (paying !== input.locationId) await requireLocation(tx, paying);
          const cls = await tx.query<{ useful_life_months: number }>(
            `select useful_life_months from app.fixed_asset_class where id = $1`, [input.classId]);
          const c = cls.rows[0];
          if (c === undefined) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_ASSET_CLASS: no such asset class' });
          if (input.residualMinor >= input.costMinor) refuse('RESIDUAL_NOT_BELOW_COST', 'the residual value must be below cost');
          const opening = input.openingAccumulatedMinor ?? 0n;
          if (opening > input.costMinor - input.residualMinor) {
            refuse('OPENING_DEPRECIATION_TOO_HIGH', 'an asset cannot arrive depreciated below its residual value');
          }
          const dup = await tx.query(`select 1 from app.fixed_asset where lower(tag) = lower($1)`, [input.tag]);
          if (dup.rows.length > 0) refuse('TAG_EXISTS', `asset tag ${input.tag} is already on the register`);
          const life = input.usefulLifeMonths ?? Number(c.useful_life_months);
          return {
            response: { assetId: id, usefulLifeMonths: life },
            apply: async (atx) => {
              await atx.query(
                `insert into app.fixed_asset
                   (tenant_id, id, write_id, hlc, class_id, tag, name, location_id, acquired_on, available_on, cost_minor,
                    residual_minor, useful_life_months, acquired_via, opening_accumulated_minor, paying_location_id,
                    reference, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.classId, input.tag, input.name, input.locationId,
                  input.acquiredOn, input.availableOn ?? input.acquiredOn, wire(input.costMinor), wire(input.residualMinor),
                  life, input.acquiredVia, wire(opening), paying, input.reference ?? null, ctx.identity.userId,
                ],
              );
            },
          };
        },
      );
      const posting = input.acquiredVia === 'OPENING'
        ? null // already on the opening position: nothing is handed to the ledger
        : await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepFixedAssets, id);
      return { ...(result.response as { assetId: string; usefulLifeMonths: number }), posting };
    }),

  depreciationPreview: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(depreciationPreviewInput)
    .query(async ({ ctx, input }) =>
      ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
        const through = monthEnd(input.throughDate);
        const plan = depreciationPlan(await registeredAssets(tx), through);
        const total = plan.reduce((a, p) => a + p.amountMinor, 0n);
        return {
          throughDate: through,
          lastRunThrough: await lastDepreciationRun(tx),
          lines: plan.map((p) => ({ assetId: p.asset.assetId, tag: p.asset.tag, name: p.asset.name, amountMinor: wire(p.amountMinor) })),
          totalMinor: wire(total),
        };
      }),
    ),

  runDepreciation: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(runDepreciationInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'depreciation_run');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.depreciation_run', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          if (monthEnd(input.throughDate) !== input.throughDate) refuse('NOT_A_MONTH_END', 'depreciation is run through a month end');
          const root = await requireRoot(tx);
          const last = await lastDepreciationRun(tx);
          if (last !== null && input.throughDate <= last) refuse('DEPRECIATION_NOT_LATER', `depreciation has been run through ${last}`);
          const plan = depreciationPlan(await registeredAssets(tx), input.throughDate);
          const total = plan.reduce((a, p) => a + p.amountMinor, 0n);
          if (total !== input.expectedTotalMinor) {
            refuse('LEDGER_MOVED', `the run now comes to ${wire(total)}, not the ${wire(input.expectedTotalMinor)} you were shown`);
          }
          if (total === 0n) refuse('NOTHING_TO_DEPRECIATE', 'no asset is due a charge through that date');
          return {
            response: { runId: id, totalMinor: wire(total), assets: plan.length },
            apply: async (atx) => {
              await atx.query(
                `insert into app.depreciation_run (tenant_id, id, write_id, hlc, through_date, total_minor, location_id, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8)`,
                [tenantId, id, key, ctx.deps.clock.next(), input.throughDate, wire(total), root, ctx.identity.userId],
              );
              for (const p of plan) {
                await atx.query(
                  `insert into app.depreciation_line (tenant_id, id, write_id, hlc, depreciation_run_id, fixed_asset_id, amount_minor)
                   values ($1,$2,$3,$4,$5,$6,$7)`,
                  [tenantId, deterministicUuid(key, 'dl', p.asset.assetId), key, ctx.deps.clock.next(), id, p.asset.assetId, wire(p.amountMinor)],
                );
              }
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepDepreciationRuns, id);
      return { ...(result.response as { runId: string; totalMinor: string; assets: number }), posting };
    }),

  disposeFixedAsset: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(disposeFixedAssetInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'fixed_asset_disposal');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.fixed_asset_disposal', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          const [a] = await registeredAssets(tx, [input.assetId]);
          if (a === undefined) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_ASSET: no such asset' });
          if (a.disposedOn !== null) refuse('ALREADY_DISPOSED', `asset ${a.tag} was disposed of on ${a.disposedOn}`);
          if (input.disposedOn < a.acquiredOn) refuse('DISPOSED_BEFORE_ACQUIRED', 'an asset is disposed of after it was acquired');
          const last = await lastDepreciationRun(tx);
          if (last !== null && input.disposedOn <= last) {
            refuse('DISPOSAL_BEFORE_LAST_RUN', `depreciation has been run through ${last}; a disposal on or before that would keep charges for months the asset was not held`);
          }
          const receiving = input.receivingLocationId ?? a.locationId;
          if (receiving !== a.locationId) await requireLocation(tx, receiving);
          const carrying = a.costMinor - a.chargedMinor;
          return {
            response: {
              disposalId: id, carryingMinor: wire(carrying), proceedsMinor: wire(input.proceedsMinor),
              gainMinor: wire(input.proceedsMinor - carrying),
            },
            apply: async (atx) => {
              await atx.query(
                `insert into app.fixed_asset_disposal
                   (tenant_id, id, write_id, hlc, fixed_asset_id, disposed_on, proceeds_minor, received_into,
                    receiving_location_id, accumulated_minor, reference, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), a.assetId, input.disposedOn, wire(input.proceedsMinor),
                  input.receivedInto ?? null, receiving, wire(a.chargedMinor), input.reference ?? null, ctx.identity.userId,
                ],
              );
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepFixedAssetDisposals, id);
      return { ...(result.response as { disposalId: string; carryingMinor: string; proceedsMinor: string; gainMinor: string }), posting };
    }),

  // ── Loans ─────────────────────────────────────────────────────────────────

  loans: permissionProcedure({ code: 'books.record', at: 'tenant' }).query(async ({ ctx }) =>
    ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
      const asAt = today();
      const loans = await loanPositions(tx);
      const status = await postingStatus(tx, 'loan', loans.map((l) => l.loanId));
      return {
        asAt,
        loans: loans.map((l) => ({ ...loanWire(l, asAt), posting: status.get(l.loanId) ?? 'pending' })),
        rootLocationId: await rootLocationId(tx),
      };
    }),
  ),

  recordLoan: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordLoanInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'loan');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.loan', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          await requireLocation(tx, input.locationId);
          const scheduled = input.schedule.reduce((a, s) => a + s.principalMinor, 0n);
          if (input.schedule.length > 0 && scheduled !== input.principalMinor) {
            refuse('SCHEDULE_DISAGREES', `the schedule repays ${wire(scheduled)} of principal, but ${wire(input.principalMinor)} was borrowed`);
          }
          if (input.schedule.some((s) => s.dueOn <= input.receivedOn)) {
            refuse('SCHEDULE_BEFORE_LOAN', 'every instalment falls due after the loan was received');
          }
          const dup = await tx.query(
            `select 1 from app.loan where lower(lender) = lower($1) and lower(reference) = lower($2)`,
            [input.lender, input.reference],
          );
          if (dup.rows.length > 0) refuse('LOAN_EXISTS', `loan ${input.reference} from ${input.lender} is already recorded`);
          return {
            response: { loanId: id, principalMinor: wire(input.principalMinor) },
            apply: async (atx) => {
              await atx.query(
                `insert into app.loan
                   (tenant_id, id, write_id, hlc, lender, reference, principal_minor, received_on, received_into,
                    location_id, recorded_by, note)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.lender, input.reference, wire(input.principalMinor),
                  input.receivedOn, input.receivedInto, input.locationId, ctx.identity.userId, input.note ?? null,
                ],
              );
              for (const s of input.schedule) {
                await atx.query(
                  `insert into app.loan_schedule_line (tenant_id, id, write_id, hlc, loan_id, due_on, principal_minor, interest_minor)
                   values ($1,$2,$3,$4,$5,$6,$7,$8)`,
                  [tenantId, deterministicUuid(key, 'lsl', s.dueOn), key, ctx.deps.clock.next(), id, s.dueOn, wire(s.principalMinor), wire(s.interestMinor)],
                );
              }
            },
          };
        },
      );
      const posting = input.receivedInto === 'OPENING'
        ? null // already on the opening position: nothing is handed to the ledger
        : await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepLoans, id);
      return { ...(result.response as { loanId: string; principalMinor: string }), posting };
    }),

  recordLoanRepayment: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordLoanRepaymentInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'loan_repayment');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.loan_repayment', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          await requireLocation(tx, input.locationId);
          const [loan] = await loanPositions(tx, undefined, [input.loanId]);
          if (loan === undefined) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_LOAN: no such loan' });
          if (input.paidOn < loan.receivedOn) refuse('PAID_BEFORE_RECEIVED', 'a repayment comes after the loan');
          if (input.principalMinor > loan.outstandingMinor) {
            refuse('REPAYS_MORE_THAN_OWED', `${wire(loan.outstandingMinor)} of principal is outstanding; ${wire(input.principalMinor)} cannot be repaid`);
          }
          return {
            response: {
              repaymentId: id, outstandingMinor: wire(loan.outstandingMinor - input.principalMinor),
              totalMinor: wire(input.principalMinor + input.interestMinor),
            },
            apply: async (atx) => {
              await atx.query(
                `insert into app.loan_repayment
                   (tenant_id, id, write_id, hlc, loan_id, paid_on, principal_minor, interest_minor, paid_from, reference,
                    location_id, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.loanId, input.paidOn, wire(input.principalMinor),
                  wire(input.interestMinor), input.paidFrom, input.reference, input.locationId, ctx.identity.userId,
                ],
              );
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepLoanRepayments, id);
      return { ...(result.response as { repaymentId: string; outstandingMinor: string; totalMinor: string }), posting };
    }),

  // ── Equity ────────────────────────────────────────────────────────────────

  equityEvents: permissionProcedure({ code: 'books.record', at: 'tenant' }).query(async ({ ctx }) =>
    ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
      const r = await tx.query<{
        id: string; kind: string; occurred_on: string; amount_minor: string; paid_from: string | null; reference: string;
        location_id: string; note: string | null;
      }>(
        `select id, kind, occurred_on::text, amount_minor::text, paid_from, reference, location_id, note
           from app.equity_event order by occurred_on desc, id desc limit 200`,
      );
      const status = await postingStatus(tx, 'equity_event', r.rows.map((x) => x.id));
      return {
        events: r.rows.map((x) => ({
          id: x.id, kind: x.kind, occurredOn: x.occurred_on, amountMinor: x.amount_minor, paidFrom: x.paid_from,
          reference: x.reference, locationId: x.location_id, note: x.note, posting: status.get(x.id) ?? 'pending',
        })),
        dividendsOwedMinor: wire(await dividendsOwed(tx)),
        rootLocationId: await rootLocationId(tx),
      };
    }),
  ),

  recordEquityEvent: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordEquityEventInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'equity_event');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.equity_event', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          await requireLocation(tx, input.locationId);
          if (input.kind === 'DIVIDEND_PAID') {
            const owed = await dividendsOwed(tx);
            if (input.amountMinor > owed) {
              refuse('NO_DIVIDEND_OWED', `${wire(owed)} of declared dividends is unpaid; declare a dividend before paying it`);
            }
          }
          return {
            response: { eventId: id, kind: input.kind, amountMinor: wire(input.amountMinor) },
            apply: async (atx) => {
              await atx.query(
                `insert into app.equity_event
                   (tenant_id, id, write_id, hlc, kind, occurred_on, amount_minor, paid_from, reference, location_id,
                    recorded_by, note)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.kind, input.occurredOn, wire(input.amountMinor),
                  input.paidFrom ?? null, input.reference, input.locationId, ctx.identity.userId, input.note ?? null,
                ],
              );
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepEquityEvents, id);
      return { ...(result.response as { eventId: string; kind: string; amountMinor: string }), posting };
    }),

  // ── Manual journals ───────────────────────────────────────────────────────

  manualJournals: permissionProcedure({ code: 'books.journal.post', at: 'tenant' })
    .input(manualJournalsInput)
    .query(async ({ ctx, input }) =>
      ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
        const heads = await tx.query<{ id: string; journal_date: string; reference: string; reason: string }>(
          `select id, journal_date::text, reference, reason from app.manual_journal
            order by journal_date desc, id desc limit $1`,
          [input.limit],
        );
        const ids = heads.rows.map((h) => h.id);
        const lines = ids.length === 0 ? [] : (await tx.query<{
          manual_journal_id: string; line_no: number; account_id: string; location_id: string;
          debit_minor: string; credit_minor: string; memo: string | null;
        }>(
          `select manual_journal_id, line_no, account_id, location_id, debit_minor::text, credit_minor::text, memo
             from app.manual_journal_line where manual_journal_id = any($1::uuid[]) order by manual_journal_id, line_no`,
          [ids],
        )).rows;
        const status = await postingStatus(tx, 'manual_journal', ids);
        return {
          journals: heads.rows.map((h) => ({
            id: h.id, journalDate: h.journal_date, reference: h.reference, reason: h.reason,
            posting: status.get(h.id) ?? 'pending',
            lines: lines.filter((l) => l.manual_journal_id === h.id).map((l) => ({
              lineNo: Number(l.line_no), accountId: l.account_id, locationId: l.location_id,
              debitMinor: l.debit_minor, creditMinor: l.credit_minor, memo: l.memo,
            })),
          })),
          accounts: await journalAccounts(tx),
          locations: await activeLocations(tx),
          rootLocationId: await rootLocationId(tx),
        };
      }),
    ),

  postManualJournal: permissionProcedure({ code: 'books.journal.post', at: 'tenant' })
    .input(postManualJournalInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'manual_journal');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.manual_journal', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          const acc = await usableAccounts(tx, [...new Set(input.lines.map((l) => l.accountId))]);
          for (const a of acc.values()) {
            if (a.control_account_kind !== null) {
              refuse('CONTROL_ACCOUNT', `${a.code} ${a.name} is a control account; it moves only through the documents its sub-ledger keeps`);
            }
          }
          for (const loc of new Set(input.lines.map((l) => l.locationId))) await requireLocation(tx, loc);
          const off = imbalanceByLocation(input.lines);
          if (off.size > 0) {
            const [loc, by] = [...off][0]!;
            refuse('JOURNAL_UNBALANCED', `debits and credits differ by ${wire(by)} at location ${loc}; a journal balances at every location`);
          }
          const total = input.lines.reduce((a, l) => a + l.debitMinor, 0n);
          return {
            response: { journalId: id, totalMinor: wire(total) },
            apply: async (atx) => {
              await atx.query(
                `insert into app.manual_journal (tenant_id, id, write_id, hlc, journal_date, reference, reason, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8)`,
                [tenantId, id, key, ctx.deps.clock.next(), input.journalDate, input.reference, input.reason, ctx.identity.userId],
              );
              let n = 0;
              for (const l of input.lines) {
                n += 1;
                await atx.query(
                  `insert into app.manual_journal_line
                     (tenant_id, id, write_id, hlc, manual_journal_id, line_no, account_id, location_id, debit_minor,
                      credit_minor, memo)
                   values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                  [
                    tenantId, deterministicUuid(key, 'mjl', String(n)), key, ctx.deps.clock.next(), id, n, l.accountId,
                    l.locationId, wire(l.debitMinor), wire(l.creditMinor), l.memo ?? null,
                  ],
                );
              }
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepManualJournals, id);
      return { ...(result.response as { journalId: string; totalMinor: string }), posting };
    }),

  // ── The accountant's figures ──────────────────────────────────────────────

  writeDownState: permissionProcedure({ code: 'books.journal.post', at: 'tenant' })
    .input(writeDownStateInput)
    .query(async ({ ctx }) =>
      ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
        const asAt = today();
        const stock = await stockByLocation(tx, asAt);
        const locs = await tx.query<{ id: string; name: string }>(
          `select id, name from app.location where deleted_at is null order by name`,
        );
        const out = [];
        for (const l of locs.rows) {
          const held = await heldWriteDown(tx, l.id);
          const s = stock.get(l.id) ?? 0n;
          if (s === 0n && held.requiredMinor === 0n) continue;
          out.push({ locationId: l.id, name: l.name, stockMinor: wire(s), heldMinor: wire(held.requiredMinor), asAt: held.asAt });
        }
        return { asAt, locations: out };
      }),
    ),

  recordInventoryWriteDown: permissionProcedure({ code: 'books.journal.post', at: 'tenant' })
    .input(recordInventoryWriteDownInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'inventory_write_down');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.inventory_write_down', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          await requireLocation(tx, input.locationId);
          const held = await heldWriteDown(tx, input.locationId);
          if (held.asAt !== null && input.asAt <= held.asAt) {
            refuse('WRITE_DOWN_NOT_LATER', `the write-down here was last stated as at ${held.asAt}`);
          }
          const stock = (await stockByLocation(tx, input.asAt)).get(input.locationId) ?? 0n;
          if (input.requiredMinor > stock) {
            refuse('WRITE_DOWN_EXCEEDS_STOCK', `the books hold ${wire(stock)} of stock here; it cannot be written down by ${wire(input.requiredMinor)}`);
          }
          const delta = input.requiredMinor - held.requiredMinor;
          if (delta === 0n) refuse('WRITE_DOWN_UNCHANGED', 'the write-down already stands at that figure');
          return {
            response: { writeDownId: id, requiredMinor: wire(input.requiredMinor), previousMinor: wire(held.requiredMinor), deltaMinor: wire(delta) },
            apply: async (atx) => {
              await atx.query(
                `insert into app.inventory_write_down
                   (tenant_id, id, write_id, hlc, as_at, location_id, required_minor, previous_minor, delta_minor, reason, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.asAt, input.locationId, wire(input.requiredMinor),
                  wire(held.requiredMinor), wire(delta), input.reason, ctx.identity.userId,
                ],
              );
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepInventoryWriteDowns, id);
      return { ...(result.response as { writeDownId: string; requiredMinor: string; previousMinor: string; deltaMinor: string }), posting };
    }),

  incomeTaxState: permissionProcedure({ code: 'books.journal.post', at: 'tenant' })
    .input(incomeTaxStateInput)
    .query(async ({ ctx, input }) =>
      ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
        const fy = await fiscalYearOf(tx, input.asAt);
        if (fy === null) return { fiscalYear: null, chargeToDateMinor: null, paidMinor: null, lastAsAt: null, rootLocationId: await rootLocationId(tx) };
        const pos = await incomeTaxPosition(tx, fy.code);
        return {
          fiscalYear: fy,
          chargeToDateMinor: wire(pos.chargeToDateMinor),
          paidMinor: wire(pos.paidMinor),
          lastAsAt: pos.asAt,
          rootLocationId: await rootLocationId(tx),
        };
      }),
    ),

  recordIncomeTaxProvision: permissionProcedure({ code: 'books.journal.post', at: 'tenant' })
    .input(recordIncomeTaxProvisionInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'income_tax_provision');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.income_tax_provision', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          const root = await requireRoot(tx);
          const fy = await fiscalYearOf(tx, input.asAt);
          if (fy === null) refuse('NO_FISCAL_YEAR', `no fiscal year contains ${input.asAt}`);
          const pos = await incomeTaxPosition(tx, fy.code);
          if (pos.asAt !== null && input.asAt <= pos.asAt) {
            refuse('PROVISION_NOT_LATER', `the charge for ${fy.code} was last stated as at ${pos.asAt}`);
          }
          const delta = input.chargeToDateMinor - pos.chargeToDateMinor;
          if (delta === 0n) refuse('PROVISION_UNCHANGED', `the charge for ${fy.code} already stands at that figure`);
          return {
            response: {
              provisionId: id, fyCode: fy.code, chargeToDateMinor: wire(input.chargeToDateMinor),
              previousMinor: wire(pos.chargeToDateMinor), deltaMinor: wire(delta),
            },
            apply: async (atx) => {
              await atx.query(
                `insert into app.income_tax_provision
                   (tenant_id, id, write_id, hlc, fy_code, as_at, charge_to_date_minor, previous_minor, delta_minor, basis,
                    location_id, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), fy.code, input.asAt, wire(input.chargeToDateMinor),
                  wire(pos.chargeToDateMinor), wire(delta), input.basis, root, ctx.identity.userId,
                ],
              );
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepIncomeTax, id);
      return {
        ...(result.response as { provisionId: string; fyCode: string; chargeToDateMinor: string; previousMinor: string; deltaMinor: string }),
        posting,
      };
    }),

  recordIncomeTaxPayment: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordIncomeTaxPaymentInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'income_tax_payment');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.income_tax_payment', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          await requireLocation(tx, input.locationId);
          const fy = await tx.query(`select 1 from app.fiscal_year where fy_code = $1`, [input.fyCode]);
          if (fy.rows.length === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_FISCAL_YEAR: no such fiscal year' });
          return {
            response: { paymentId: id, amountMinor: wire(input.amountMinor) },
            apply: async (atx) => {
              await atx.query(
                `insert into app.income_tax_payment
                   (tenant_id, id, write_id, hlc, fy_code, paid_on, amount_minor, paid_from, reference, location_id, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.fyCode, input.paidOn, wire(input.amountMinor),
                  input.paidFrom, input.reference, input.locationId, ctx.identity.userId,
                ],
              );
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepIncomeTax, id);
      return { ...(result.response as { paymentId: string; amountMinor: string }), posting };
    }),
};
