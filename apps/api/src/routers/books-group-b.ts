/**
 * BOOKS, GROUP B (0041) — the accounting documents the ledger can mostly work
 * out for itself.
 *
 * Every document follows one shape:
 *
 *   a QUERY pre-fills it from what the system already holds — the bureau's
 *   payroll figures, the tax accounts' balances, the ageing, the receipts a
 *   supplier has delivered, the opening stock count — and a MUTATION records
 *   only what a person must add: a date, a reference, the account the money
 *   left, a figure the ledger cannot know.
 *
 * Where the person was SHOWN a derived figure and agreed to it (the tax net,
 * the allowance required, the chart fingerprint), the mutation carries it
 * back and the server re-derives it; a ledger that moved underneath them is
 * refused by name rather than booked against a number nobody saw.
 *
 * ── POSTING ───────────────────────────────────────────────────────────────
 * Recording a document then runs ITS sweep at once, so the person learns
 * straight away whether it posted or opened an exception (and why). The
 * hourly `ledger.posting_sweep` job remains the backstop and posts anything
 * this missed; a document is never posted twice (`je_one_per_source`).
 *
 * ── WHO ───────────────────────────────────────────────────────────────────
 * Recording is `books.record` at the tenant root. Policy and the chart are
 * CONFIRMED with `books.policy.confirm` — the qualified accountant's act
 * (CLAUDE.md §2.8); proposing a policy is `books.settings.manage`. Reading a
 * pre-fill shows money, so it needs `books.record` too; the policy and chart
 * views need `gl.view`. Every read is tenant-scoped by RLS.
 */
import { TRPCError } from '@trpc/server';
import {
  allowancePreviewInput,
  approveChartInput,
  confirmBooksPolicyInput,
  landedCostDraftInput,
  payrollOwedInput,
  proposeBooksPolicyInput,
  recordLandedCostInput,
  recordOpeningBalanceInput,
  recordPayrollPaymentInput,
  recordSupplierInvoiceInput,
  recordTaxSettlementInput,
  runAllowanceInput,
  supplierInvoiceDraftInput,
  taxProposalInput,
  PAYROLL_LIABILITIES,
} from '@erp/contracts';
import {
  ageingBands,
  allocateLandedCost,
  chartApprovalState,
  costingInForce,
  currentAllowance,
  derivedOpening,
  directReceipts,
  deterministicUuid,
  landedCostReceipt,
  latestPolicy,
  openingPosition,
  payPeriodOwed,
  proposeTaxSettlement,
  receiptsForInvoice,
  requiredAllowance,
  rootLocationId,
  sweepCreditLossAllowance,
  sweepLandedCosts,
  sweepOpeningBalances,
  sweepPayrollPayments,
  sweepSupplierInvoices,
  sweepTaxSettlements,
  type BooksPolicy,
  type DocumentSweepResult,
  type PostingRunner,
  type SweepOptions,
} from '@erp/db';
import { POSTING_RULE_VERSION } from '@erp/ops';
import type { Queryable } from '../db.js';
import { runIdempotent, type JsonValue } from '../pipeline.js';
import { permissionProcedure } from '../trpc.js';
import { addCalendarDays, wire } from '../wire.js';
import { receiptTaxes } from './receiving.js';

export function refuse(code: string, message: string): never {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message: `${code}: ${message}` });
}

export async function requireLocation(tx: Queryable, locationId: string): Promise<void> {
  const r = await tx.query(`select 1 from app.location where id = $1 and deleted_at is null`, [locationId]);
  if (r.rows.length === 0) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_LOCATION: no such location' });
}

export async function requireRoot(tx: Queryable): Promise<string> {
  const root = await rootLocationId(tx);
  if (root === null) {
    refuse('NO_ROOT_LOCATION', 'the business needs exactly one top-level location to book tenant-wide figures at');
  }
  return root;
}

// ---------------------------------------------------------------------------
// Posting straight after recording
// ---------------------------------------------------------------------------

export type Sweep = (runner: PostingRunner, opts: SweepOptions) => Promise<DocumentSweepResult>;

export interface PostingWire {
  status: 'posted' | 'duplicate' | 'exception' | 'pending';
  journalEntryId: string | null;
  errorCode: string | null;
  detail: string | null;
  [key: string]: string | null;
}

export async function postNow(
  runner: PostingRunner,
  tenantId: string,
  postedBy: string,
  sweep: Sweep,
  sourceId: string,
): Promise<PostingWire> {
  const r = await sweep(runner, { tenantId, postedBy, postingRuleVersion: POSTING_RULE_VERSION });
  const o = r.outcomes.find((x) => x.sourceId === sourceId);
  if (o === undefined) return { status: 'pending', journalEntryId: null, errorCode: null, detail: null };
  const res = o.result;
  if (res.status === 'exception') {
    return { status: 'exception', journalEntryId: null, errorCode: res.errorCode, detail: res.detail };
  }
  return { status: res.status, journalEntryId: res.journalEntryId, errorCode: null, detail: null };
}

// ---------------------------------------------------------------------------
// Policy
// ---------------------------------------------------------------------------

function policyWire(p: BooksPolicy | null): JsonValue {
  if (p === null) return null;
  return {
    id: p.id,
    costingMethod: p.costingMethod,
    landedCostAllocation: p.landedCostAllocation,
    creditLoss: p.creditLossBandDays === null || p.creditLossRatesBp === null
      ? null
      : { bandDays: [...p.creditLossBandDays], ratesBp: [...p.creditLossRatesBp] },
    setBy: p.setBy,
    note: p.note,
    confirmedBy: p.confirmedBy,
    confirmedAt: p.confirmedAt,
    createdAt: p.createdAt,
  };
}

function samePolicy(p: BooksPolicy, q: {
  costingMethod: string | null; landedCostAllocation: string | null;
  creditLoss: { bandDays: number[]; ratesBp: number[] } | null;
}): boolean {
  const a = JSON.stringify([p.costingMethod, p.landedCostAllocation, p.creditLossBandDays, p.creditLossRatesBp]);
  const b = JSON.stringify([q.costingMethod, q.landedCostAllocation, q.creditLoss?.bandDays ?? null, q.creditLoss?.ratesBp ?? null]);
  return a === b;
}

function confirmed(p: BooksPolicy | null): p is BooksPolicy & { confirmedAt: string } {
  return p !== null && p.confirmedAt !== null;
}

// ---------------------------------------------------------------------------

export const booksGroupBProcedures = {
  // ── Policy ────────────────────────────────────────────────────────────────

  policy: permissionProcedure({ code: 'gl.view', at: 'tenant' }).query(async ({ ctx }) => {
    const creditPolicy = await ctx.deps.policyStore.get(ctx.identity.tenantId);
    return ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
      const p = await latestPolicy(tx);
      return {
        policy: policyWire(p),
        costingInForce: costingInForce(p),
        landedCostsInForce: confirmed(p) && p.landedCostAllocation !== null,
        allowanceInForce: confirmed(p) && p.creditLossRatesBp !== null,
        /** The credit screen's ageing bands — the natural edges to set rates against. */
        defaultBandDays: [...creditPolicy.ageingBucketDays],
      };
    });
  }),

  proposePolicy: permissionProcedure({ code: 'books.settings.manage', at: 'tenant' })
    .input(proposeBooksPolicyInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.policy.propose', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          const current = await latestPolicy(tx);
          if (current !== null && current.confirmedAt === null && samePolicy(current, input)) {
            return { response: { policyId: current.id, unchanged: true }, apply: async () => {} };
          }
          const id = deterministicUuid(key, 'books_policy');
          return {
            response: { policyId: id, unchanged: false },
            apply: async (atx) => {
              await atx.query(
                `insert into app.books_policy
                   (tenant_id, id, write_id, hlc, costing_method, landed_cost_allocation,
                    credit_loss_band_days, credit_loss_rates_bp, set_by, note)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.costingMethod, input.landedCostAllocation,
                  input.creditLoss?.bandDays ?? null, input.creditLoss?.ratesBp ?? null,
                  ctx.identity.userId, input.note ?? null,
                ],
              );
            },
          };
        },
      );
      return result.response;
    }),

  /**
   * The accountant confirms THE version they read. A newer proposal since
   * refuses (`POLICY_CHANGED`): confirming a policy nobody read is the thing
   * the gate exists to stop. Confirming appends a copy marked confirmed.
   */
  confirmPolicy: permissionProcedure({ code: 'books.policy.confirm', at: 'tenant' })
    .input(confirmBooksPolicyInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.policy.confirm', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          const current = await latestPolicy(tx);
          if (current === null) refuse('NO_POLICY', 'there is no proposed policy to confirm');
          if (current.confirmedAt !== null) {
            if (current.id === input.policyId) {
              return { response: { policyId: current.id, confirmedAt: current.confirmedAt }, apply: async () => {} };
            }
          }
          if (current.id !== input.policyId) {
            refuse('POLICY_CHANGED', 'the policy was changed after you opened it — review the current version');
          }
          const id = deterministicUuid(key, 'books_policy');
          return {
            response: { policyId: id, confirmedAt: new Date().toISOString() },
            apply: async (atx) => {
              await atx.query(
                `insert into app.books_policy
                   (tenant_id, id, write_id, hlc, costing_method, landed_cost_allocation,
                    credit_loss_band_days, credit_loss_rates_bp, set_by, note, confirmed_by, confirmed_at)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,transaction_timestamp())`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), current.costingMethod, current.landedCostAllocation,
                  current.creditLossBandDays === null ? null : [...current.creditLossBandDays],
                  current.creditLossRatesBp === null ? null : [...current.creditLossRatesBp],
                  current.setBy, input.note ?? current.note, ctx.identity.userId,
                ],
              );
            },
          };
        },
      );
      return result.response;
    }),

  // ── Payroll payments ──────────────────────────────────────────────────────

  payrollOwed: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(payrollOwedInput)
    .query(async ({ ctx, input }) =>
      ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
        const periods = await tx.query<{ id: string; code: string; starts_on: string; ends_on: string; status: string }>(
          `select id, code, starts_on::text, ends_on::text, status from app.pay_period
            where status in ('posted','paid') ${input.payPeriodId === undefined ? '' : 'and id = $1'}
            order by ends_on desc, id limit 24`,
          input.payPeriodId === undefined ? [] : [input.payPeriodId],
        );
        const out = [];
        for (const p of periods.rows) {
          const paid = await tx.query<{ liability: string; id: string; paid_on: string; reference: string; amount_minor: string }>(
            `select liability, id, paid_on::text, reference, amount_minor::text
               from app.payroll_payment where pay_period_id = $1`,
            [p.id],
          );
          const paidBy = new Map(paid.rows.map((r) => [r.liability, r]));
          const liabilities = [];
          for (const liability of PAYROLL_LIABILITIES) {
            const owed = await payPeriodOwed(tx, p.id, liability);
            const pay = paidBy.get(liability);
            liabilities.push({
              liability,
              owedMinor: wire(owed?.totalMinor ?? 0n),
              payment: pay === undefined
                ? null
                : { id: pay.id, paidOn: pay.paid_on, reference: pay.reference, amountMinor: pay.amount_minor },
            });
          }
          out.push({ id: p.id, code: p.code, startsOn: p.starts_on, endsOn: p.ends_on, status: p.status, liabilities });
        }
        /** Where a tenant-wide payment is booked unless the person says otherwise. */
        return { periods: out, rootLocationId: await rootLocationId(tx) };
      }),
    ),

  recordPayrollPayment: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordPayrollPaymentInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'payroll_payment');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.payroll_payment', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          await requireLocation(tx, input.locationId);
          const owed = await payPeriodOwed(tx, input.payPeriodId, input.liability);
          if (owed === null) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_PAY_PERIOD: no such pay period' });
          if (owed.status !== 'posted' && owed.status !== 'paid') {
            refuse('PAY_PERIOD_NOT_POSTED', `the pay period is ${owed.status}; its payroll journal must be posted before it is paid`);
          }
          if (owed.totalMinor <= 0n) refuse('NOTHING_OWED', `the pay period owes nothing for ${input.liability}`);
          const dup = await tx.query(
            `select 1 from app.payroll_payment where pay_period_id = $1 and liability = $2`,
            [input.payPeriodId, input.liability],
          );
          if (dup.rows.length > 0) refuse('ALREADY_PAID', `${input.liability} for this pay period is already recorded as paid`);
          return {
            response: { paymentId: id, amountMinor: wire(owed.totalMinor) },
            apply: async (atx) => {
              await atx.query(
                `insert into app.payroll_payment
                   (tenant_id, id, write_id, hlc, pay_period_id, liability, amount_minor, paid_on, paid_from,
                    reference, location_id, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.payPeriodId, input.liability, wire(owed.totalMinor),
                  input.paidOn, input.paidFrom, input.reference, input.locationId, ctx.identity.userId,
                ],
              );
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepPayrollPayments, id);
      return { ...(result.response as { paymentId: string; amountMinor: string }), posting };
    }),

  // ── Tax settlements ───────────────────────────────────────────────────────

  taxProposal: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(taxProposalInput)
    .query(async ({ ctx, input }) =>
      ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
        const p = await proposeTaxSettlement(tx, input.throughDate);
        return {
          rootLocationId: await rootLocationId(tx),
          throughDate: p.throughDate,
          lastThroughDate: p.lastThroughDate,
          outputMinor: wire(p.outputMinor),
          inputMinor: wire(p.inputMinor),
          netMinor: wire(p.netMinor),
          parts: p.parts.map((x) => ({
            locationId: x.locationId, outputMinor: wire(x.outputMinor), inputMinor: wire(x.inputMinor),
          })),
        };
      }),
    ),

  recordTaxSettlement: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordTaxSettlementInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'tax_settlement');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.tax_settlement', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          await requireLocation(tx, input.locationId);
          const p = await proposeTaxSettlement(tx, input.throughDate);
          if (p.lastThroughDate !== null && input.throughDate <= p.lastThroughDate) {
            refuse('SETTLEMENT_NOT_LATER', `tax is already settled through ${p.lastThroughDate}`);
          }
          if (p.netMinor !== input.expectedNetMinor) {
            refuse('LEDGER_MOVED', `the net payable is now ${wire(p.netMinor)}, not the ${wire(input.expectedNetMinor)} you were shown — review it again`);
          }
          if (p.netMinor <= 0n) {
            refuse('NOTHING_PAYABLE', 'input tax covers output tax for this range; there is nothing to pay');
          }
          if (input.paidOn < input.throughDate) refuse('PAID_BEFORE_RANGE_END', 'the payment date is before the end of the range it settles');
          const paid = input.filedMinor ?? p.netMinor;
          return {
            response: {
              settlementId: id, proposedNetMinor: wire(p.netMinor), paidMinor: wire(paid),
              differenceMinor: wire(paid - p.netMinor),
            },
            apply: async (atx) => {
              await atx.query(
                `insert into app.tax_settlement
                   (tenant_id, id, write_id, hlc, through_date, output_minor, input_minor, proposed_net_minor,
                    paid_minor, paid_on, paid_from, reference, location_id, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.throughDate, wire(p.outputMinor), wire(p.inputMinor),
                  wire(p.netMinor), wire(paid), input.paidOn, input.paidFrom, input.reference, input.locationId,
                  ctx.identity.userId,
                ],
              );
              for (const part of p.parts) {
                await atx.query(
                  `insert into app.tax_settlement_line
                     (tenant_id, id, write_id, hlc, tax_settlement_id, location_id, output_minor, input_minor)
                   values ($1,$2,$3,$4,$5,$6,$7,$8)`,
                  [
                    tenantId, deterministicUuid(key, 'tax_settlement_line', part.locationId), key, ctx.deps.clock.next(),
                    id, part.locationId, wire(part.outputMinor), wire(part.inputMinor),
                  ],
                );
              }
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepTaxSettlements, id);
      return { ...(result.response as { settlementId: string; proposedNetMinor: string; paidMinor: string; differenceMinor: string }), posting };
    }),

  // ── Credit-loss allowance ─────────────────────────────────────────────────

  allowancePreview: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(allowancePreviewInput)
    .query(async ({ ctx, input }) =>
      ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
        const p = await latestPolicy(tx);
        const current = await currentAllowance(tx);
        if (p === null || p.creditLossBandDays === null || p.creditLossRatesBp === null) {
          return { inForce: false, reason: 'NO_RATES', bands: [], requiredMinor: null, currentMinor: wire(current.requiredMinor), lastAsAt: current.asAt };
        }
        const bands = await ageingBands(tx, input.asAt, p.creditLossBandDays);
        const required = requiredAllowance(bands.totals, p.creditLossRatesBp);
        return {
          inForce: p.confirmedAt !== null,
          reason: p.confirmedAt === null ? 'RATES_UNCONFIRMED' : null,
          bands: bands.labels.map((label, i) => ({
            label, outstandingMinor: wire(bands.totals[i]!), rateBp: p.creditLossRatesBp![i]!,
          })),
          requiredMinor: wire(required),
          currentMinor: wire(current.requiredMinor),
          lastAsAt: current.asAt,
          deltaMinor: wire(required - current.requiredMinor),
        };
      }),
    ),

  runAllowance: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(runAllowanceInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'credit_loss_allowance_run');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.credit_loss_allowance', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          const p = await latestPolicy(tx);
          if (!confirmed(p) || p.creditLossBandDays === null || p.creditLossRatesBp === null) {
            refuse('ALLOWANCE_POLICY_UNCONFIRMED', 'the accountant has not confirmed credit-loss rates; the allowance cannot run on a proposal');
          }
          const root = await requireRoot(tx);
          const current = await currentAllowance(tx);
          if (current.asAt !== null && input.asAt <= current.asAt) {
            refuse('ALLOWANCE_NOT_LATER', `the allowance was last brought up to date as at ${current.asAt}`);
          }
          const bands = await ageingBands(tx, input.asAt, p.creditLossBandDays);
          const required = requiredAllowance(bands.totals, p.creditLossRatesBp);
          if (required !== input.expectedRequiredMinor) {
            refuse('LEDGER_MOVED', `the allowance required is now ${wire(required)}, not the ${wire(input.expectedRequiredMinor)} you were shown`);
          }
          const delta = required - current.requiredMinor;
          if (delta === 0n) refuse('ALLOWANCE_UNCHANGED', 'the allowance already stands at what the rates require');
          return {
            response: { runId: id, requiredMinor: wire(required), previousMinor: wire(current.requiredMinor), deltaMinor: wire(delta) },
            apply: async (atx) => {
              await atx.query(
                `insert into app.credit_loss_allowance_run
                   (tenant_id, id, write_id, hlc, as_at, policy_id, required_minor, previous_minor, delta_minor,
                    location_id, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.asAt, p.id, wire(required),
                  wire(current.requiredMinor), wire(delta), root, ctx.identity.userId,
                ],
              );
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepCreditLossAllowance, id);
      return { ...(result.response as { runId: string; requiredMinor: string; previousMinor: string; deltaMinor: string }), posting };
    }),

  // ── Supplier invoices ─────────────────────────────────────────────────────

  supplierInvoiceDraft: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(supplierInvoiceDraftInput)
    .query(async ({ ctx, input }) =>
      ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
        if (input.supplierId === undefined) {
          const s = await tx.query<{ id: string; code: string; name: string; payment_terms_days: number; receipts: string }>(
            `select s.id, s.code, s.name, s.payment_terms_days, count(gr.id)::text as receipts
               from app.supplier s
               join app.goods_receipt gr on gr.tenant_id = s.tenant_id and gr.supplier_id = s.id
              where not exists (select 1 from app.supplier_invoice_receipt sir
                                 where sir.tenant_id = gr.tenant_id and sir.goods_receipt_id = gr.id)
              group by s.id, s.code, s.name, s.payment_terms_days
              order by s.name, s.id`,
          );
          // Direct receipts (0045) name no supplier, so any supplier's invoice
          // may bill them: while there are any, every supplier is offered.
          const direct = (await directReceipts(tx, { uninvoiced: true })).length;
          const others = direct === 0 ? [] : (await tx.query<{ id: string; code: string; name: string; payment_terms_days: number }>(
            `select id, code, name, payment_terms_days from app.supplier
              where deleted_at is null and not (id = any($1::uuid[])) order by name, id`,
            [s.rows.map((x) => x.id)],
          )).rows.map((x) => ({ ...x, receipts: '0' }));
          return {
            taxCodes: [],
            suppliers: [...s.rows, ...others].map((x) => ({
              id: x.id, code: x.code, name: x.name, paymentTermsDays: Number(x.payment_terms_days), uninvoicedReceipts: Number(x.receipts),
            })),
            directReceipts: direct,
            supplier: null,
            receipts: [],
            unbilledDirectReceipts: [],
          };
        }
        const s = await tx.query<{ id: string; code: string; name: string; payment_terms_days: number }>(
          `select id, code, name, payment_terms_days from app.supplier where id = $1`,
          [input.supplierId],
        );
        const sup = s.rows[0];
        if (sup === undefined) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_SUPPLIER: no such supplier' });
        const receipts = await receiptsForInvoice(tx, { supplierId: input.supplierId });
        // The jurisdiction pack's codes, for an invoice whose tax differs from
        // what the receipts recorded (the pack is the tenant's own: §2.5).
        const codes = await tx.query<{ code: string; name: string; input_deductible: boolean }>(
          `select tc.code, tc.name, tc.input_deductible
             from platform.tax_code tc
             join platform.tenant t on t.jurisdiction_code = tc.jurisdiction_code
            where t.id = app.current_tenant()
            order by tc.code`,
        );
        const unbilled = await directReceipts(tx, { uninvoiced: true });
        const names = await tx.query<{ id: string; name: string }>(
          `select id, name from app.product where id = any($1::uuid[])`,
          [[...new Set(unbilled.map((d) => d.productId))]],
        );
        const productNames = new Map(names.rows.map((p) => [p.id, p.name]));
        return {
          taxCodes: codes.rows.map((c) => ({ code: c.code, name: c.name, inputDeductible: c.input_deductible })),
          suppliers: [],
          supplier: { id: sup.id, code: sup.code, name: sup.name, paymentTermsDays: Number(sup.payment_terms_days) },
          receipts: receipts.map((r) => ({
            id: r.receiptId, locationId: r.locationId, businessDate: r.businessDate,
            supplierInvoiceRef: r.supplierInvoiceRef, netMinor: wire(r.netMinor), taxMinor: wire(r.taxMinor),
            grniMinor: wire(r.grniMinor),
          })),
          directReceipts: 0,
          // Stock received straight on the stock ledger, not yet billed. One
          // with no cost cannot be billed until it has posted at the average.
          unbilledDirectReceipts: unbilled.map((d) => ({
            id: d.movementId, locationId: d.locationId, productId: d.productId,
            productName: productNames.get(d.productId) ?? d.productId, businessDate: d.businessDate,
            qty: wire(d.qty), qtyScale: d.qtyScale, grniMinor: d.grniMinor === null ? null : wire(d.grniMinor),
          })),
        };
      }),
    ),

  recordSupplierInvoice: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordSupplierInvoiceInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'supplier_invoice');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.supplier_invoice', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          await requireLocation(tx, input.locationId);
          const s = await tx.query<{ payment_terms_days: number }>(
            `select payment_terms_days from app.supplier where id = $1`, [input.supplierId]);
          const sup = s.rows[0];
          if (sup === undefined) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_SUPPLIER: no such supplier' });
          const receipts = await receiptsForInvoice(tx, { receiptIds: input.receiptIds });
          if (receipts.length !== input.receiptIds.length) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_RECEIPT: a goods receipt on this invoice does not exist' });
          }
          for (const r of receipts) {
            if (r.supplierId !== input.supplierId) refuse('RECEIPT_OTHER_SUPPLIER', `receipt ${r.receiptId} is from another supplier`);
            if (r.invoicedBy !== null) refuse('RECEIPT_ALREADY_INVOICED', `receipt ${r.receiptId} is already on an invoice`);
          }
          // Direct receipts (0045): RECEIPT movements with no goods receipt.
          const direct = await directReceipts(tx, { movementIds: input.movementIds });
          if (direct.length !== new Set(input.movementIds).size) {
            throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_RECEIPT: a receipt on this invoice does not exist' });
          }
          for (const d of direct) {
            if (d.invoicedBy !== null) refuse('RECEIPT_ALREADY_INVOICED', `receipt ${d.movementId} is already on an invoice`);
            if (d.grniMinor === null) {
              refuse('RECEIPT_NOT_VALUED', `receipt ${d.movementId} carries no cost and has not been valued yet; it can be billed once it has posted`);
            }
          }
          const dupe = await tx.query(
            `select 1 from app.supplier_invoice where supplier_id = $1 and lower(invoice_ref) = lower($2)`,
            [input.supplierId, input.invoiceRef],
          );
          if (dupe.rows.length > 0) refuse('INVOICE_DUPLICATE', `invoice ${input.invoiceRef} from this supplier is already recorded`);
          // Omitted: the invoice carries the tax the receipts recorded, per code,
          // so a claim a receipt already made is neither repeated nor reversed.
          const taxes = input.taxes !== undefined
            ? await receiptTaxes(tx, input.taxes)
            : (await tx.query<{ tax_code: string; tax_minor: string; input_deductible: boolean }>(
                `select tax_code, sum(tax_minor)::text as tax_minor, bool_and(input_deductible) as input_deductible
                   from app.goods_receipt_tax_line
                  where goods_receipt_id = any($1::uuid[])
                  group by tax_code order by tax_code`,
                [input.receiptIds],
              )).rows.map((t) => ({ taxCode: t.tax_code, taxMinor: BigInt(t.tax_minor), inputDeductible: t.input_deductible }));
          const dueDate = input.dueDate ?? addCalendarDays(input.invoiceDate, Number(sup.payment_terms_days));
          const grni = receipts.reduce((a, r) => a + r.grniMinor, 0n) + direct.reduce((a, d) => a + (d.grniMinor ?? 0n), 0n);
          return {
            response: {
              invoiceId: id, dueDate, totalMinor: wire(input.totalMinor), receiptsMinor: wire(grni),
            },
            apply: async (atx) => {
              await atx.query(
                `insert into app.supplier_invoice
                   (tenant_id, id, write_id, hlc, supplier_id, invoice_ref, invoice_date, due_date, total_minor,
                    location_id, recorded_by, note)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.supplierId, input.invoiceRef, input.invoiceDate,
                  dueDate, wire(input.totalMinor), input.locationId, ctx.identity.userId, input.note ?? null,
                ],
              );
              for (const r of receipts) {
                await atx.query(
                  `insert into app.supplier_invoice_receipt
                     (tenant_id, id, write_id, hlc, supplier_invoice_id, goods_receipt_id)
                   values ($1,$2,$3,$4,$5,$6)`,
                  [tenantId, deterministicUuid(key, 'sir', r.receiptId), key, ctx.deps.clock.next(), id, r.receiptId],
                );
              }
              for (const d of direct) {
                await atx.query(
                  `insert into app.supplier_invoice_movement
                     (tenant_id, id, write_id, hlc, supplier_invoice_id, stock_movement_id)
                   values ($1,$2,$3,$4,$5,$6)`,
                  [tenantId, deterministicUuid(key, 'sim', d.movementId), key, ctx.deps.clock.next(), id, d.movementId],
                );
              }
              for (const t of taxes) {
                await atx.query(
                  `insert into app.supplier_invoice_tax
                     (tenant_id, id, write_id, hlc, supplier_invoice_id, tax_code, tax_minor, input_deductible)
                   values ($1,$2,$3,$4,$5,$6,$7,$8)`,
                  [tenantId, deterministicUuid(key, 'sit', t.taxCode), key, ctx.deps.clock.next(), id, t.taxCode, wire(t.taxMinor), t.inputDeductible],
                );
              }
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepSupplierInvoices, id);
      return { ...(result.response as { invoiceId: string; dueDate: string; totalMinor: string; receiptsMinor: string }), posting };
    }),

  // ── Landed costs ──────────────────────────────────────────────────────────

  landedCostDraft: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(landedCostDraftInput)
    .query(async ({ ctx, input }) =>
      ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
        if (input.goodsReceiptId === undefined) {
          const r = await tx.query<{ id: string; business_date: string; location_id: string; supplier_name: string; net: string; landed: string }>(
            `select gr.id, gr.business_date::text, gr.location_id, s.name as supplier_name,
                    coalesce((select sum(l.line_net_minor) from app.goods_receipt_line l
                               where l.tenant_id = gr.tenant_id and l.goods_receipt_id = gr.id), 0)::text as net,
                    coalesce((select sum(lc.amount_minor) from app.landed_cost lc
                               where lc.tenant_id = gr.tenant_id and lc.goods_receipt_id = gr.id), 0)::text as landed
               from app.goods_receipt gr
               join app.supplier s on s.tenant_id = gr.tenant_id and s.id = gr.supplier_id
              order by gr.business_date desc, gr.id desc limit 50`,
          );
          return {
            receipts: r.rows.map((x) => ({
              id: x.id, businessDate: x.business_date, locationId: x.location_id, supplierName: x.supplier_name,
              netMinor: x.net, landedMinor: x.landed,
            })),
            receipt: null,
          };
        }
        const d = await landedCostReceipt(tx, input.goodsReceiptId);
        if (d === null) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_RECEIPT: no such goods receipt' });
        const existing = await tx.query<{ id: string; kind: string; amount_minor: string; incurred_on: string; reference: string | null }>(
          `select id, kind, amount_minor::text, incurred_on::text, reference from app.landed_cost
            where goods_receipt_id = $1 order by incurred_on, id`,
          [input.goodsReceiptId],
        );
        return {
          receipts: [],
          receipt: {
            id: d.receiptId, locationId: d.locationId, businessDate: d.businessDate,
            suggestedFreightMinor: wire(d.suggestedFreightMinor),
            lines: d.targets.map((t) => ({ lineId: t.lineId, productId: t.productId, stocked: t.stocked, netMinor: wire(t.netMinor) })),
            landed: existing.rows.map((x) => ({
              id: x.id, kind: x.kind, amountMinor: x.amount_minor, incurredOn: x.incurred_on, reference: x.reference,
            })),
          },
        };
      }),
    ),

  recordLandedCost: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordLandedCostInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'landed_cost');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.landed_cost', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          const p = await latestPolicy(tx);
          if (!confirmed(p) || p.landedCostAllocation === null) {
            refuse('LANDED_COST_POLICY_UNCONFIRMED', 'the accountant has not confirmed how landed costs are split across a receipt');
          }
          const d = await landedCostReceipt(tx, input.goodsReceiptId);
          if (d === null) throw new TRPCError({ code: 'NOT_FOUND', message: 'UNKNOWN_RECEIPT: no such goods receipt' });
          if (d.targets.length === 0) refuse('RECEIPT_HAS_NO_LINES', 'the goods receipt has no lines to add the cost to');
          if (input.incurredOn < d.businessDate) refuse('INCURRED_BEFORE_RECEIPT', 'a landed cost cannot be incurred before the goods arrived');
          const split = allocateLandedCost(input.amountMinor, d.targets);
          return {
            response: {
              landedCostId: id,
              allocations: d.targets.map((t, i) => ({ lineId: t.lineId, productId: t.productId, amountMinor: wire(split[i]!) })),
            },
            apply: async (atx) => {
              await atx.query(
                `insert into app.landed_cost
                   (tenant_id, id, write_id, hlc, goods_receipt_id, kind, amount_minor, payee, reference,
                    incurred_on, allocation, recorded_by)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.goodsReceiptId, input.kind, wire(input.amountMinor),
                  input.payee ?? null, input.reference ?? null, input.incurredOn, p.landedCostAllocation, ctx.identity.userId,
                ],
              );
              for (const [i, t] of d.targets.entries()) {
                await atx.query(
                  `insert into app.landed_cost_allocation
                     (tenant_id, id, write_id, hlc, landed_cost_id, goods_receipt_line_id, product_id, location_id, amount_minor)
                   values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
                  [
                    tenantId, deterministicUuid(key, 'lca', t.lineId), key, ctx.deps.clock.next(), id, t.lineId,
                    t.productId, d.locationId, wire(split[i]!),
                  ],
                );
              }
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepLandedCosts, id);
      return { ...(result.response as { landedCostId: string; allocations: { lineId: string; productId: string; amountMinor: string }[] }), posting };
    }),

  // ── The opening position ──────────────────────────────────────────────────

  openingDraft: permissionProcedure({ code: 'books.record', at: 'tenant' }).query(async ({ ctx }) =>
    ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
      const existing = await tx.query<{ id: string; as_at: string; stated_capital_minor: string; retained_earnings_minor: string; created_at: string }>(
        `select id, as_at::text, stated_capital_minor::text, retained_earnings_minor::text, created_at::text
           from app.opening_balance limit 1`,
      );
      const d = await derivedOpening(tx);
      const accounts = await tx.query<{ id: string; code: string; name: string; account_type: string; control_account_kind: string | null }>(
        `select id, code, name, account_type, control_account_kind from app.gl_account
          where is_postable and is_active and account_type in ('ASSET','LIABILITY','EQUITY')
          order by code`,
      );
      const pos = openingPosition({
        openingId: '', asAt: '', rootLocationId: d.rootLocationId ?? '',
        stock: d.stock, cash: d.cash, typed: [], statedCapitalMinor: 0n,
      });
      // Who an opening balance may name (0043): a customer with a credit
      // account (the charge opens it), and any supplier.
      const customers = await tx.query<{ id: string; code: string; name: string; terms_days: number }>(
        `select c.id, c.code, c.name, ca.terms_days
           from app.customer c
           join app.customer_account ca on ca.tenant_id = c.tenant_id and ca.customer_id = c.id and ca.deleted_at is null
          where c.deleted_at is null
          order by c.name, c.id`,
      );
      const suppliers = await tx.query<{ id: string; code: string; name: string; payment_terms_days: number }>(
        `select id, code, name, payment_terms_days from app.supplier where deleted_at is null order by name, id`,
      );
      const locations = await tx.query<{ id: string; code: string; name: string }>(
        `select id, code, name from app.location where deleted_at is null order by code, id`,
      );
      const x = existing.rows[0];
      return {
        locations: locations.rows.map((l) => ({ id: l.id, code: l.code, name: l.name })),
        customers: customers.rows.map((c) => ({ id: c.id, code: c.code, name: c.name, termsDays: c.terms_days })),
        suppliers: suppliers.rows.map((p) => ({ id: p.id, code: p.code, name: p.name, termsDays: p.payment_terms_days })),
        recorded: x === undefined ? null : {
          id: x.id, asAt: x.as_at, statedCapitalMinor: x.stated_capital_minor,
          retainedEarningsMinor: x.retained_earnings_minor, recordedAt: x.created_at,
        },
        rootLocationId: d.rootLocationId,
        stock: d.stock.map((s) => ({ locationId: s.locationId, productCategoryId: s.productCategoryId, valueMinor: wire(s.valueMinor) })),
        uncostedStockLines: d.uncostedStockLines,
        cash: d.cash.map((c) => ({ locationId: c.locationId, accountId: c.accountId, kind: c.kind, balanceMinor: wire(c.balanceMinor) })),
        derivedNetMinor: wire(pos.netAssetsMinor),
        /** Accounts a person may type an opening balance against: not a control account. */
        accounts: accounts.rows
          .filter((a) => a.control_account_kind === null)
          .map((a) => ({ id: a.id, code: a.code, name: a.name, accountType: a.account_type })),
      };
    }),
  ),

  recordOpeningBalance: permissionProcedure({ code: 'books.record', at: 'tenant' })
    .input(recordOpeningBalanceInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const id = deterministicUuid(key, 'opening_balance');
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.opening_balance', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          const already = await tx.query(`select 1 from app.opening_balance limit 1`);
          if (already.rows.length > 0) refuse('OPENING_ALREADY_RECORDED', 'the opening position is recorded once; correct it with a journal');
          const root = await requireRoot(tx);
          const d = await derivedOpening(tx);
          if (d.uncostedStockLines > 0) {
            refuse('OPENING_STOCK_UNCOSTED', `${d.uncostedStockLines} opening stock line(s) carry no unit cost; cost them before opening the books`);
          }
          const ids = [...new Set(input.typed.map((t) => t.accountId))];
          if (ids.length > 0) {
            const acc = await tx.query<{ id: string; control_account_kind: string | null; account_type: string }>(
              `select id, control_account_kind, account_type from app.gl_account
                where id = any($1::uuid[]) and is_postable and is_active`,
              [ids],
            );
            const ok = new Map(acc.rows.map((a) => [a.id, a]));
            for (const aid of ids) {
              const a = ok.get(aid);
              if (a === undefined) refuse('ACCOUNT_UNUSABLE', `account ${aid} does not exist, is a heading, or is inactive`);
              if (a.control_account_kind !== null) {
                refuse('CONTROL_ACCOUNT', 'a control account opens from its own records (stock count, cash accounts, customer and supplier balances), not a typed figure');
              }
              if (!['ASSET', 'LIABILITY', 'EQUITY'].includes(a.account_type)) {
                refuse('NOT_A_BALANCE_SHEET_ACCOUNT', 'an opening position holds assets, liabilities and equity only');
              }
            }
            for (const loc of new Set(input.typed.map((t) => t.locationId))) await requireLocation(tx, loc);
          }
          const typed = input.typed.map((t) => ({
            locationId: t.locationId, accountId: t.accountId,
            debitMinor: t.side === 'DEBIT' ? t.amountMinor : 0n,
            creditMinor: t.side === 'CREDIT' ? t.amountMinor : 0n,
            memo: t.memo,
          }));
          // ── Per customer and per supplier (0043) ──
          const accountOf = new Map<string, string>();
          const customerIds = [...new Set(input.receivables.map((r) => r.customerId))];
          if (customerIds.length > 0) {
            const ca = await tx.query<{ customer_id: string; id: string }>(
              `select ca.customer_id, ca.id from app.customer_account ca
                 join app.customer c on c.tenant_id = ca.tenant_id and c.id = ca.customer_id and c.deleted_at is null
                where ca.customer_id = any($1::uuid[]) and ca.deleted_at is null`,
              [customerIds],
            );
            for (const a of ca.rows) accountOf.set(a.customer_id, a.id);
            for (const c of customerIds) {
              if (!accountOf.has(c)) {
                refuse('NO_CREDIT_ACCOUNT', `customer ${c} does not exist or has no credit account; open one before giving them an opening balance`);
              }
            }
          }
          const supplierIds = [...new Set(input.payables.map((p) => p.supplierId))];
          if (supplierIds.length > 0) {
            const sp = await tx.query<{ id: string }>(
              `select id from app.supplier where id = any($1::uuid[]) and deleted_at is null`, [supplierIds]);
            const known = new Set(sp.rows.map((x) => x.id));
            for (const sid of supplierIds) if (!known.has(sid)) refuse('SUPPLIER_NOT_FOUND', `supplier ${sid} does not exist`);
            const refs = new Set<string>();
            for (const p of input.payables) {
              const k = `${p.supplierId}|${p.invoiceRef.toLowerCase()}`;
              if (refs.has(k)) refuse('DUPLICATE_INVOICE_REF', `invoice ${p.invoiceRef} is given twice for one supplier`);
              refs.add(k);
            }
            const clash = await tx.query<{ invoice_ref: string }>(
              `select invoice_ref from app.supplier_invoice
                where (supplier_id, lower(invoice_ref)) in (select * from unnest($1::uuid[], $2::text[]))`,
              [input.payables.map((p) => p.supplierId), input.payables.map((p) => p.invoiceRef.toLowerCase())],
            );
            if (clash.rows[0] !== undefined) {
              refuse('DUPLICATE_INVOICE_REF', `the supplier already has an invoice ${clash.rows[0].invoice_ref} on file`);
            }
          }
          for (const loc of new Set([...input.receivables, ...input.payables].map((x) => x.locationId))) {
            await requireLocation(tx, loc);
          }
          const receivables = input.receivables.map((r) => ({ locationId: r.locationId, customerId: r.customerId, amountMinor: r.amountMinor }));
          const payables = input.payables.map((p) => ({ locationId: p.locationId, supplierId: p.supplierId, amountMinor: p.amountMinor }));
          const pos = openingPosition({
            openingId: id, asAt: input.asAt, rootLocationId: root,
            stock: d.stock, cash: d.cash, typed, receivables, payables, statedCapitalMinor: input.statedCapitalMinor,
          });
          if (pos.impliedRetainedEarningsMinor !== input.retainedEarningsMinor) {
            refuse(
              'OPENING_UNBALANCED',
              `assets less liabilities less stated capital come to ${wire(pos.impliedRetainedEarningsMinor)}, ` +
                `but retained earnings of ${wire(input.retainedEarningsMinor)} were stated — find the difference of ` +
                `${wire(pos.impliedRetainedEarningsMinor - input.retainedEarningsMinor)}; it is never filled in`,
            );
          }
          return {
            response: { openingId: id, netAssetsMinor: wire(pos.netAssetsMinor) },
            apply: async (atx) => {
              await atx.query(
                `insert into app.opening_balance
                   (tenant_id, id, write_id, hlc, as_at, stated_capital_minor, retained_earnings_minor,
                    location_id, recorded_by, note)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), input.asAt, wire(input.statedCapitalMinor),
                  wire(input.retainedEarningsMinor), root, ctx.identity.userId, input.note ?? null,
                ],
              );
              let n = 0;
              const line = async (
                kind: 'STOCK' | 'CASH' | 'TYPED' | 'RECEIVABLE' | 'PAYABLE', loc: string, accountId: string | null,
                categoryId: string | null, signedDebit: bigint, memo: string | null,
                party: { customerId?: string; supplierId?: string } = {},
              ) => {
                n += 1;
                await atx.query(
                  `insert into app.opening_balance_line
                     (tenant_id, id, write_id, hlc, opening_balance_id, kind, account_id, product_category_id,
                      location_id, debit_minor, credit_minor, memo, customer_id, supplier_id)
                   values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
                  [
                    tenantId, deterministicUuid(key, 'obl', String(n)), key, ctx.deps.clock.next(), id, kind, accountId,
                    categoryId, loc, wire(signedDebit > 0n ? signedDebit : 0n), wire(signedDebit < 0n ? -signedDebit : 0n), memo,
                    party.customerId ?? null, party.supplierId ?? null,
                  ],
                );
              };
              for (const s of d.stock) await line('STOCK', s.locationId, null, s.productCategoryId, s.valueMinor, 'opening stock');
              for (const c of d.cash) await line('CASH', c.locationId, c.accountId, null, c.balanceMinor, 'opening balance');
              for (const t of typed) await line('TYPED', t.locationId, t.accountId, null, t.debitMinor - t.creditMinor, t.memo ?? null);
              // Exactly which counts this position took in (0045). A count that
              // arrives later — a tablet syncing after the books opened — is not
              // in here, and posts on its own as a correction.
              for (const mid of d.movementIds) {
                await atx.query(
                  `insert into app.opening_balance_movement
                     (tenant_id, id, write_id, hlc, opening_balance_id, stock_movement_id)
                   values ($1,$2,$3,$4,$5,$6)`,
                  [tenantId, deterministicUuid(key, 'obm', mid), key, ctx.deps.clock.next(), id, mid],
                );
              }
              // The customer's credit ledger opens with the same figure: dated the
              // opening day (nothing before it is in these books), due when the
              // old invoice was due (what ageing counts from).
              for (const [i, r] of input.receivables.entries()) {
                await line('RECEIVABLE', r.locationId, null, null, r.amountMinor, 'opening balance', { customerId: r.customerId });
                await atx.query(
                  `insert into app.credit_entry
                     (tenant_id, id, write_id, hlc, account_id, kind, amount_minor,
                      business_date, due_date, source_kind, source_id, applies_to_id)
                   values ($1,$2,$3,$4,$5,'CHARGE',$6,$7::date,$8::date,'OPENING',$9,null)`,
                  [
                    tenantId, deterministicUuid(key, 'opening_charge', String(i)), key, ctx.deps.clock.next(),
                    accountOf.get(r.customerId)!, wire(r.amountMinor), input.asAt, r.dueDate, id,
                  ],
                );
              }
              // The supplier's bill opens unpaid, for payments to allocate against.
              for (const [i, p] of input.payables.entries()) {
                await line('PAYABLE', p.locationId, null, null, -p.amountMinor, 'opening balance', { supplierId: p.supplierId });
                await atx.query(
                  `insert into app.supplier_invoice
                     (tenant_id, id, write_id, hlc, supplier_id, invoice_ref, invoice_date, due_date, total_minor,
                      location_id, recorded_by, note, opening_balance_id)
                   values ($1,$2,$3,$4,$5,$6,$7::date,$8::date,$9,$10,$11,'owed on the day the books opened',$12)`,
                  [
                    tenantId, deterministicUuid(key, 'opening_invoice', String(i)), key, ctx.deps.clock.next(),
                    p.supplierId, p.invoiceRef, p.invoiceDate, p.dueDate, wire(p.amountMinor), p.locationId,
                    ctx.identity.userId, id,
                  ],
                );
              }
            },
          };
        },
      );
      const posting = await postNow(ctx.deps.runner, tenantId, ctx.identity.userId, sweepOpeningBalances, id);
      return { ...(result.response as { openingId: string; netAssetsMinor: string }), posting };
    }),

  // ── Chart approval ────────────────────────────────────────────────────────

  chart: permissionProcedure({ code: 'gl.view', at: 'tenant' }).query(async ({ ctx }) =>
    ctx.deps.runner.withTenant(ctx.identity.tenantId, async (tx) => {
      const state = await chartApprovalState(tx);
      const accounts = await tx.query<{
        id: string; code: string; name: string; account_type: string; report_line_key: string;
        is_active: boolean; roles: string[] | null;
      }>(
        `select a.id, a.code, a.name, a.account_type, a.report_line_key, a.is_active,
                (select array_agg(distinct m.posting_role order by m.posting_role)
                   from app.gl_account_mapping m where m.tenant_id = a.tenant_id and m.account_id = a.id) as roles
           from app.gl_account a order by a.code`,
      );
      const lines = await tx.query<{ code: string; section: string; term: string | null; label: string; sort_order: number }>(
        `select code, section, term, label, sort_order from platform.statement_line order by sort_order`,
      );
      return {
        status: state.status,
        fingerprint: state.current.fingerprint,
        accountCount: state.current.accountCount,
        mappingCount: state.current.mappingCount,
        approval: state.approval === null ? null : { ...state.approval },
        statementLines: lines.rows.map((l) => ({ code: l.code, section: l.section, term: l.term, label: l.label })),
        accounts: accounts.rows.map((a) => ({
          id: a.id, code: a.code, name: a.name, accountType: a.account_type, reportLineKey: a.report_line_key,
          isActive: a.is_active, roles: a.roles ?? [],
        })),
      };
    }),
  ),

  approveChart: permissionProcedure({ code: 'books.policy.confirm', at: 'tenant' })
    .input(approveChartInput)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.identity.tenantId;
      const key = input.idempotencyKey;
      const result = await runIdempotent<JsonValue>(
        { runner: ctx.deps.runner, clock: ctx.deps.clock },
        ctx.identity,
        { op: 'books.chart.approve', idempotencyKey: key, claimedHlc: input.claimedHlc, clientWallAt: input.clientWallAt },
        input,
        async (tx) => {
          const state = await chartApprovalState(tx);
          if (state.current.fingerprint !== input.fingerprint) {
            refuse('CHART_CHANGED', 'the chart changed after you reviewed it — review the current version');
          }
          if (state.status === 'approved') {
            return { response: { approvalId: state.approval!.id, fingerprint: state.current.fingerprint }, apply: async () => {} };
          }
          const id = deterministicUuid(key, 'chart_approval');
          return {
            response: { approvalId: id, fingerprint: state.current.fingerprint },
            apply: async (atx) => {
              await atx.query(
                `insert into app.chart_approval
                   (tenant_id, id, write_id, hlc, approved_by, approver_name, qualification, fingerprint,
                    account_count, note)
                 values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
                [
                  tenantId, id, key, ctx.deps.clock.next(), ctx.identity.userId, input.approverName,
                  input.qualification, state.current.fingerprint, state.current.accountCount, input.note ?? null,
                ],
              );
            },
          };
        },
      );
      return result.response;
    }),
};
