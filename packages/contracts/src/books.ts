/**
 * BOOKS, GROUP B (0041) — what the ledger mostly works out, over the wire.
 *
 * Each document here is PRE-FILLED by a query from what the system already
 * holds, and its write carries only what a person must supply: a date, a
 * reference, the account the money left from, a figure the ledger cannot
 * know. Where the write also carries a figure the person was SHOWN (the tax
 * proposal, the allowance required, the chart fingerprint), the server
 * re-derives it and refuses if the ledger moved underneath them — they agreed
 * to a number, and must not silently be booked against a different one.
 *
 * Money is a decimal string of minor units (ADR-0004). These are online
 * accounting acts: none of them is queued offline (offline_mode 'never').
 */
import { z } from 'zod';
import { goodsReceiptTaxInput } from './procurement.js';
import {
  mutationEnvelope,
  zBusinessDate,
  zScaledInt,
  zScaledIntNonNeg,
  zScaledIntPos,
  zUuid,
} from './wire.js';

const zReference = z.string().trim().min(1).max(80);
const zNote = z.string().trim().min(1).max(500);
export const PAID_FROM = ['BANK', 'MOBILE_MONEY', 'CASH'] as const;
const zPaidFrom = z.enum(PAID_FROM);

// ---------------------------------------------------------------------------
// Accounting policy — proposed, then confirmed by the accountant
// ---------------------------------------------------------------------------

export const COSTING_METHODS = ['WEIGHTED_AVERAGE'] as const;
export const LANDED_COST_ALLOCATIONS = ['BY_VALUE'] as const;

/**
 * Propose a policy. It is NOT in force until confirmed: costing does not
 * relieve stock, and the allowance cannot run, on a proposal.
 */
export const proposeBooksPolicyInput = z
  .object({
    ...mutationEnvelope,
    costingMethod: z.enum(COSTING_METHODS).nullable(),
    landedCostAllocation: z.enum(LANDED_COST_ALLOCATIONS).nullable(),
    /** Band edges in days past due, ascending, and one rate per band (current, each, the tail). */
    creditLoss: z
      .object({
        bandDays: z.array(z.number().int().min(1).max(3650)).min(1).max(8),
        ratesBp: z.array(z.number().int().min(0).max(10000)).min(3).max(10),
      })
      .strict()
      .superRefine((v, ctx) => {
        for (let i = 1; i < v.bandDays.length; i += 1) {
          if (v.bandDays[i]! <= v.bandDays[i - 1]!) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bandDays', i], message: 'band edges must increase' });
          }
        }
        if (v.ratesBp.length !== v.bandDays.length + 2) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom, path: ['ratesBp'],
            message: `one rate per band: ${v.bandDays.length + 2} expected`,
          });
        }
      })
      .nullable(),
    note: zNote.optional(),
  })
  .strict();
export type ProposeBooksPolicyInput = z.input<typeof proposeBooksPolicyInput>;

/** Confirm THE version the accountant read — refused if a newer one was proposed since. */
export const confirmBooksPolicyInput = z
  .object({ ...mutationEnvelope, policyId: zUuid, note: zNote.optional() })
  .strict();
export type ConfirmBooksPolicyInput = z.input<typeof confirmBooksPolicyInput>;

// ---------------------------------------------------------------------------
// Payroll payments
// ---------------------------------------------------------------------------

export const PAYROLL_LIABILITIES = ['NET_PAY', 'EMPLOYEE_TAX', 'SOCIAL_SECURITY', 'OTHER_DEDUCTIONS'] as const;

/** Without an id: the pay periods posted or paid, newest first, each with what it owes. */
export const payrollOwedInput = z.object({ payPeriodId: zUuid.optional() }).strict();

/** The amount is NOT on the wire: it is what the posted pay period owes. */
export const recordPayrollPaymentInput = z
  .object({
    ...mutationEnvelope,
    payPeriodId: zUuid,
    liability: z.enum(PAYROLL_LIABILITIES),
    paidOn: zBusinessDate,
    paidFrom: zPaidFrom,
    reference: zReference,
    locationId: zUuid,
  })
  .strict();
export type RecordPayrollPaymentInput = z.input<typeof recordPayrollPaymentInput>;

// ---------------------------------------------------------------------------
// Tax settlements
// ---------------------------------------------------------------------------

export const taxProposalInput = z.object({ throughDate: zBusinessDate }).strict();

export const recordTaxSettlementInput = z
  .object({
    ...mutationEnvelope,
    throughDate: zBusinessDate,
    /** The net the person was shown. Refused if the ledger no longer agrees. */
    expectedNetMinor: zScaledInt,
    /** The filed amount, ONLY when the return differed from the proposal. */
    filedMinor: zScaledIntNonNeg.optional(),
    paidOn: zBusinessDate,
    paidFrom: zPaidFrom,
    reference: zReference,
    locationId: zUuid,
  })
  .strict();
export type RecordTaxSettlementInput = z.input<typeof recordTaxSettlementInput>;

// ---------------------------------------------------------------------------
// The credit-loss allowance
// ---------------------------------------------------------------------------

export const allowancePreviewInput = z.object({ asAt: zBusinessDate }).strict();

export const runAllowanceInput = z
  .object({
    ...mutationEnvelope,
    asAt: zBusinessDate,
    /** The requirement the person was shown. Refused if ageing moved. */
    expectedRequiredMinor: zScaledIntNonNeg,
  })
  .strict();
export type RunAllowanceInput = z.input<typeof runAllowanceInput>;

// ---------------------------------------------------------------------------
// Supplier invoices
// ---------------------------------------------------------------------------

/** Without a supplier: the suppliers with receipts no invoice has billed. */
export const supplierInvoiceDraftInput = z.object({ supplierId: zUuid.optional() }).strict();

export const recordSupplierInvoiceInput = z
  .object({
    ...mutationEnvelope,
    supplierId: zUuid,
    invoiceRef: zReference,
    invoiceDate: zBusinessDate,
    /** Defaults to the invoice date plus the supplier's payment terms. */
    dueDate: zBusinessDate.optional(),
    totalMinor: zScaledIntPos,
    receiptIds: z.array(zUuid).max(50).default([]),
    /**
     * RECEIPT movements recorded straight on the stock ledger rather than as
     * a goods receipt (0045). They name no supplier, so any supplier's
     * invoice may bill them; each clears what it put on GRNI.
     */
    movementIds: z.array(zUuid).max(50).default([]),
    /**
     * The tax printed on the invoice, per code. OMITTED means "as the
     * receipts recorded it" — the server copies their tax lines, so nothing
     * already claimed is reversed. An EMPTY list says the invoice carries no
     * tax, and a claim a receipt made is then reversed into price variance.
     */
    taxes: z.array(goodsReceiptTaxInput).max(20).optional(),
    locationId: zUuid,
    note: zNote.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (new Set(v.receiptIds).size !== v.receiptIds.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['receiptIds'], message: 'each receipt once' });
    }
    if (new Set(v.movementIds).size !== v.movementIds.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['movementIds'], message: 'each receipt once' });
    }
    if (v.receiptIds.length + v.movementIds.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['receiptIds'], message: 'an invoice bills at least one receipt' });
    }
    const codes = (v.taxes ?? []).map((t) => t.taxCode);
    if (new Set(codes).size !== codes.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['taxes'], message: 'each tax code once' });
    }
    if (v.dueDate !== undefined && v.dueDate < v.invoiceDate) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['dueDate'], message: 'due on or after the invoice date' });
    }
  });
export type RecordSupplierInvoiceInput = z.input<typeof recordSupplierInvoiceInput>;

// ---------------------------------------------------------------------------
// Landed costs
// ---------------------------------------------------------------------------

export const LANDED_COST_KINDS = ['FREIGHT', 'DUTY', 'CLEARING', 'OTHER'] as const;

/** Without a receipt: the most recent receipts, to pick one. */
export const landedCostDraftInput = z.object({ goodsReceiptId: zUuid.optional() }).strict();

export const recordLandedCostInput = z
  .object({
    ...mutationEnvelope,
    goodsReceiptId: zUuid,
    kind: z.enum(LANDED_COST_KINDS),
    amountMinor: zScaledIntPos,
    incurredOn: zBusinessDate,
    payee: z.string().trim().min(1).max(120).optional(),
    reference: zReference.optional(),
  })
  .strict();
export type RecordLandedCostInput = z.input<typeof recordLandedCostInput>;

// ---------------------------------------------------------------------------
// The opening position
// ---------------------------------------------------------------------------

export const openingTypedLine = z
  .object({
    accountId: zUuid,
    locationId: zUuid,
    side: z.enum(['DEBIT', 'CREDIT']),
    amountMinor: zScaledIntPos,
    memo: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

/**
 * What one customer owed on the day (0043). Opens the customer's credit
 * ledger too, so the customer needs a credit account. The due date is the
 * one on the old invoice: it is what ageing counts from.
 */
export const openingReceivableLine = z
  .object({
    customerId: zUuid,
    /** Where the debt sits. */
    locationId: zUuid,
    amountMinor: zScaledIntPos,
    dueDate: zBusinessDate,
  })
  .strict();

/** What was owed to one supplier (0043), opened as an unpaid supplier invoice. */
export const openingPayableLine = z
  .object({
    supplierId: zUuid,
    locationId: zUuid,
    invoiceRef: z.string().trim().min(1).max(80),
    invoiceDate: zBusinessDate,
    dueDate: zBusinessDate,
    amountMinor: zScaledIntPos,
  })
  .strict()
  .refine((p) => p.dueDate >= p.invoiceDate, { message: 'the due date cannot be before the invoice date', path: ['dueDate'] });

export const recordOpeningBalanceInput = z
  .object({
    ...mutationEnvelope,
    asAt: zBusinessDate,
    statedCapitalMinor: zScaledIntNonNeg,
    /** Signed: positive is accumulated profit. Must AGREE; never filled in. */
    retainedEarningsMinor: zScaledInt,
    typed: z.array(openingTypedLine).max(100).default([]),
    receivables: z.array(openingReceivableLine).max(2000).default([]),
    payables: z.array(openingPayableLine).max(2000).default([]),
    note: zNote.optional(),
  })
  .strict()
  .refine((o) => o.payables.every((p) => p.invoiceDate <= o.asAt), {
    message: 'an opening supplier invoice is dated on or before the opening date', path: ['payables'],
  });
export type RecordOpeningBalanceInput = z.input<typeof recordOpeningBalanceInput>;

// ---------------------------------------------------------------------------
// Chart approval (CLAUDE.md §2.8)
// ---------------------------------------------------------------------------

export const approveChartInput = z
  .object({
    ...mutationEnvelope,
    /** The fingerprint the accountant reviewed. Refused if the chart changed since. */
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    approverName: z.string().trim().min(1).max(120),
    qualification: z.string().trim().min(1).max(200),
    note: zNote.optional(),
  })
  .strict();
export type ApproveChartInput = z.input<typeof approveChartInput>;

// ===========================================================================
// GROUP C (0042) — what only a person can say
// ===========================================================================
//
// Supplier payments, debit notes, the asset register, loans, equity, manual
// journals, and the accountant's write-down and income-tax figures. As in
// Group B, each is pre-filled where the ledger can help, and a figure the
// person was SHOWN (a depreciation run's total) is re-derived and refused if
// it moved.

const zName = z.string().trim().min(1).max(120);
const zCode = z.string().trim().min(1).max(40);
const zMonths = z.number().int().min(1).max(1200);
const zReason = z.string().trim().min(1).max(500);

// ---------------------------------------------------------------------------
// Supplier payments
// ---------------------------------------------------------------------------

/** With a supplier: their open invoices. Always: the open landed costs. */
export const supplierPaymentDraftInput = z.object({ supplierId: zUuid.optional() }).strict();

export const supplierPaymentAllocationInput = z.union([
  z.object({ invoiceId: zUuid, amountMinor: zScaledIntPos }).strict(),
  z.object({ landedCostId: zUuid, amountMinor: zScaledIntPos }).strict(),
]);

/**
 * The amount is NOT on the wire: it is the sum of the allocations, so a
 * payment is always wholly set against bills. Invoices need the supplier;
 * landed costs may be paid to a payee who is not a supplier on file.
 */
export const recordSupplierPaymentInput = z
  .object({
    ...mutationEnvelope,
    supplierId: zUuid.optional(),
    payee: zName.optional(),
    paidOn: zBusinessDate,
    paidFrom: zPaidFrom,
    reference: zReference,
    locationId: zUuid,
    allocations: z.array(supplierPaymentAllocationInput).min(1).max(50),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.supplierId === undefined && v.payee === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['payee'], message: 'name the supplier or the payee' });
    }
    const ids = v.allocations.map((a) => ('invoiceId' in a ? a.invoiceId : a.landedCostId));
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['allocations'], message: 'each bill once' });
    }
    if (v.supplierId === undefined && v.allocations.some((a) => 'invoiceId' in a)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['supplierId'], message: 'paying an invoice needs its supplier' });
    }
  });
export type RecordSupplierPaymentInput = z.input<typeof recordSupplierPaymentInput>;

// ---------------------------------------------------------------------------
// Debit notes — goods returned to a supplier
// ---------------------------------------------------------------------------

/** With a supplier: their returned stock not yet credited, and their open invoices. */
export const purchaseReturnDraftInput = z.object({ supplierId: zUuid.optional() }).strict();

export const recordPurchaseReturnInput = z
  .object({
    ...mutationEnvelope,
    supplierId: zUuid,
    /** The invoice the note reduces. It must still be open by at least the note's total. */
    invoiceId: zUuid,
    /** The RETURN_TO_SUPPLIER stock movements the note credits. */
    movementIds: z.array(zUuid).min(1).max(100),
    noteRef: zReference,
    returnDate: zBusinessDate,
    totalMinor: zScaledIntPos,
    /** The tax on the supplier's note, per code. Omitted: none. */
    taxes: z.array(goodsReceiptTaxInput).max(20).default([]),
    locationId: zUuid,
    note: zNote.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (new Set(v.movementIds).size !== v.movementIds.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['movementIds'], message: 'each movement once' });
    }
    const codes = v.taxes.map((t) => t.taxCode);
    if (new Set(codes).size !== codes.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['taxes'], message: 'each tax code once' });
    }
  });
export type RecordPurchaseReturnInput = z.input<typeof recordPurchaseReturnInput>;

// ---------------------------------------------------------------------------
// The asset register
// ---------------------------------------------------------------------------

/** A class names its accounts and a default life. Setting one is an accounting policy. */
export const createAssetClassInput = z
  .object({
    ...mutationEnvelope,
    code: zCode,
    name: zName,
    costAccountId: zUuid,
    accumulatedAccountId: zUuid,
    expenseAccountId: zUuid,
    usefulLifeMonths: zMonths,
  })
  .strict()
  .refine((v) => v.costAccountId !== v.accumulatedAccountId, {
    path: ['accumulatedAccountId'], message: 'cost and accumulated depreciation are separate accounts',
  });
export type CreateAssetClassInput = z.input<typeof createAssetClassInput>;

export const ASSET_ACQUIRED_VIA = ['BANK', 'MOBILE_MONEY', 'CASH', 'OPENING'] as const;

export const recordFixedAssetInput = z
  .object({
    ...mutationEnvelope,
    classId: zUuid,
    tag: zCode,
    name: zName,
    locationId: zUuid,
    acquiredOn: zBusinessDate,
    /** When it was ready for use. Depreciation starts the month after. Defaults to acquiredOn. */
    availableOn: zBusinessDate.optional(),
    costMinor: zScaledIntPos,
    residualMinor: zScaledIntNonNeg.default('0'),
    /** Defaults to the class's. */
    usefulLifeMonths: zMonths.optional(),
    /** OPENING: already on the opening position, so no entry is posted. */
    acquiredVia: z.enum(ASSET_ACQUIRED_VIA),
    /** OPENING only: depreciation charged before the books began. */
    openingAccumulatedMinor: zScaledIntNonNeg.optional(),
    /** Where the money left. Defaults to the asset's location. */
    payingLocationId: zUuid.optional(),
    reference: zReference.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.availableOn !== undefined && v.availableOn < v.acquiredOn) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['availableOn'], message: 'ready for use on or after acquisition' });
    }
    if (v.openingAccumulatedMinor !== undefined && v.acquiredVia !== 'OPENING') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['openingAccumulatedMinor'], message: 'only an asset on the opening position arrives depreciated' });
    }
  });
export type RecordFixedAssetInput = z.input<typeof recordFixedAssetInput>;

/** The register, and what a run through `throughDate` would charge. */
export const depreciationPreviewInput = z.object({ throughDate: zBusinessDate }).strict();

export const runDepreciationInput = z
  .object({
    ...mutationEnvelope,
    /** A month end. */
    throughDate: zBusinessDate,
    /** The total the person was shown. Refused if the register moved. */
    expectedTotalMinor: zScaledIntPos,
  })
  .strict();
export type RunDepreciationInput = z.input<typeof runDepreciationInput>;

export const disposeFixedAssetInput = z
  .object({
    ...mutationEnvelope,
    assetId: zUuid,
    disposedOn: zBusinessDate,
    proceedsMinor: zScaledIntNonNeg,
    /** Required when there are proceeds; absent when scrapped for nothing. */
    receivedInto: zPaidFrom.optional(),
    receivingLocationId: zUuid.optional(),
    reference: zReference.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if ((v.proceedsMinor === 0n) !== (v.receivedInto === undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['receivedInto'], message: 'say where proceeds were received, and only when there are some' });
    }
  });
export type DisposeFixedAssetInput = z.input<typeof disposeFixedAssetInput>;

// ---------------------------------------------------------------------------
// Loans
// ---------------------------------------------------------------------------

export const loanScheduleLineInput = z
  .object({ dueOn: zBusinessDate, principalMinor: zScaledIntNonNeg, interestMinor: zScaledIntNonNeg })
  .strict();

export const recordLoanInput = z
  .object({
    ...mutationEnvelope,
    lender: zName,
    reference: zReference,
    principalMinor: zScaledIntPos,
    receivedOn: zBusinessDate,
    /** OPENING: already on the opening position, so no entry is posted. */
    receivedInto: z.enum(ASSET_ACQUIRED_VIA),
    locationId: zUuid,
    /** The lender's repayment schedule, as the agreement states it. Never computed from a rate. */
    schedule: z.array(loanScheduleLineInput).max(600).default([]),
    note: zNote.optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    const dates = v.schedule.map((s) => s.dueOn);
    if (new Set(dates).size !== dates.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['schedule'], message: 'one line per due date' });
    }
  });
export type RecordLoanInput = z.input<typeof recordLoanInput>;

export const recordLoanRepaymentInput = z
  .object({
    ...mutationEnvelope,
    loanId: zUuid,
    paidOn: zBusinessDate,
    /** Both from the lender's statement. */
    principalMinor: zScaledIntNonNeg,
    interestMinor: zScaledIntNonNeg,
    paidFrom: zPaidFrom,
    reference: zReference,
    locationId: zUuid,
  })
  .strict()
  .refine((v) => v.principalMinor !== 0n || v.interestMinor !== 0n, {
    path: ['principalMinor'], message: 'a repayment of something',
  });
export type RecordLoanRepaymentInput = z.input<typeof recordLoanRepaymentInput>;

// ---------------------------------------------------------------------------
// Equity
// ---------------------------------------------------------------------------

export const EQUITY_EVENT_KINDS = ['CAPITAL_INTRODUCED', 'DIVIDEND_DECLARED', 'DIVIDEND_PAID'] as const;

export const recordEquityEventInput = z
  .object({
    ...mutationEnvelope,
    kind: z.enum(EQUITY_EVENT_KINDS),
    occurredOn: zBusinessDate,
    amountMinor: zScaledIntPos,
    /** Absent for a declaration, which moves no money. */
    paidFrom: zPaidFrom.optional(),
    reference: zReference,
    locationId: zUuid,
    note: zNote.optional(),
  })
  .strict()
  .refine((v) => (v.kind === 'DIVIDEND_DECLARED') === (v.paidFrom === undefined), {
    path: ['paidFrom'], message: 'capital and dividend payments say where the money moved; a declaration does not',
  });
export type RecordEquityEventInput = z.input<typeof recordEquityEventInput>;

// ---------------------------------------------------------------------------
// Manual journals
// ---------------------------------------------------------------------------

export const manualJournalLineInput = z
  .object({
    accountId: zUuid,
    locationId: zUuid,
    debitMinor: zScaledIntNonNeg.default('0'),
    creditMinor: zScaledIntNonNeg.default('0'),
    memo: z.string().trim().min(1).max(200).optional(),
  })
  .strict()
  .refine((l) => (l.debitMinor === 0n) !== (l.creditMinor === 0n), { message: 'each line is a debit or a credit' });

export const postManualJournalInput = z
  .object({
    ...mutationEnvelope,
    journalDate: zBusinessDate,
    reference: zReference,
    /** Why — required. A journal nobody can explain is the first thing an auditor asks about. */
    reason: zReason,
    lines: z.array(manualJournalLineInput).min(2).max(100),
  })
  .strict();
export type PostManualJournalInput = z.input<typeof postManualJournalInput>;

export const manualJournalsInput = z.object({ limit: z.number().int().min(1).max(200).default(50) }).strict();

// ---------------------------------------------------------------------------
// The accountant's figures
// ---------------------------------------------------------------------------

/** Per location: the write-down held now, and the stock it is held against. */
export const writeDownStateInput = z.object({}).strict();

/**
 * The write-down REQUIRED at a location as at a date — the accountant's
 * figure, never derived. The server posts the change from what is held.
 */
export const recordInventoryWriteDownInput = z
  .object({
    ...mutationEnvelope,
    asAt: zBusinessDate,
    locationId: zUuid,
    requiredMinor: zScaledIntNonNeg,
    reason: zReason,
  })
  .strict();
export type RecordInventoryWriteDownInput = z.input<typeof recordInventoryWriteDownInput>;

export const incomeTaxStateInput = z.object({ asAt: zBusinessDate }).strict();

/**
 * The accountant's income-tax charge for the fiscal year TO DATE — one
 * figure, never a rate. The server posts the change from what is provided.
 */
export const recordIncomeTaxProvisionInput = z
  .object({
    ...mutationEnvelope,
    asAt: zBusinessDate,
    chargeToDateMinor: zScaledIntNonNeg,
    /** How the accountant arrived at it — their working, in words. */
    basis: zReason,
  })
  .strict();
export type RecordIncomeTaxProvisionInput = z.input<typeof recordIncomeTaxProvisionInput>;

export const recordIncomeTaxPaymentInput = z
  .object({
    ...mutationEnvelope,
    /** The fiscal year the payment is for — an instalment or the final settlement. */
    fyCode: zCode,
    paidOn: zBusinessDate,
    amountMinor: zScaledIntPos,
    paidFrom: zPaidFrom,
    reference: zReference,
    locationId: zUuid,
  })
  .strict();
export type RecordIncomeTaxPaymentInput = z.input<typeof recordIncomeTaxPaymentInput>;
