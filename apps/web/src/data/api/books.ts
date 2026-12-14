/**
 * The tenant's books switches, from the client side.
 *
 * Reading is online here (the Books screen); the receiving form reads the SAME
 * setting from the synced `books_setting` rows instead (data/queries/
 * purchase-tax.ts), because a yard signs for goods with the radio off.
 *
 * Changing it is CONFIGURATION, not trade, so it is an online mutation and is
 * refused offline, out loud, with nothing queued (see `apiMutate`).
 */
import {
  createAssetClassInput,
  disposeFixedAssetInput,
  postManualJournalInput,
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
  type CreateAssetClassInput,
  type DisposeFixedAssetInput,
  type PostManualJournalInput,
  type RecordEquityEventInput,
  type RecordFixedAssetInput,
  type RecordIncomeTaxPaymentInput,
  type RecordIncomeTaxProvisionInput,
  type RecordInventoryWriteDownInput,
  type RecordLoanInput,
  type RecordLoanRepaymentInput,
  type RecordPurchaseReturnInput,
  type RecordSupplierPaymentInput,
  type RunDepreciationInput,
  approveChartInput,
  confirmBooksPolicyInput,
  proposeBooksPolicyInput,
  recordLandedCostInput,
  recordOpeningBalanceInput,
  recordPayrollPaymentInput,
  recordSupplierInvoiceInput,
  recordTaxSettlementInput,
  runAllowanceInput,
  setPurchaseTaxCaptureInput,
  type ApproveChartInput,
  type ConfirmBooksPolicyInput,
  type ProposeBooksPolicyInput,
  type RecordLandedCostInput,
  type RecordOpeningBalanceInput,
  type RecordPayrollPaymentInput,
  type RecordSupplierInvoiceInput,
  type RecordTaxSettlementInput,
  type RunAllowanceInput,
  type SetPurchaseTaxCaptureInput,
} from '@erp/contracts';
import type { MinorUnits } from '@erp/money';
import {
  apiMutate,
  apiQuery,
  asArray,
  asBoolean,
  asCount,
  asOptionalScaled,
  asOptionalString,
  asRecord,
  asScaled,
  asString,
  ApiShapeError,
  type ApiCallOptions,
  type ApiResult,
} from './client';
import { guard } from './guard';

export interface BooksSettings {
  readonly capturePurchaseTax: boolean;
  /** Null until the switch has ever been set; it is OFF until then. */
  readonly changedAt: string | null;
  readonly changedBy: string | null;
  readonly reason: string | null;
}

function mapSettings(json: unknown, what: string): BooksSettings {
  const r = asRecord(json, what);
  return {
    capturePurchaseTax: asBoolean(r['capturePurchaseTax'], 'capturePurchaseTax'),
    changedAt: asOptionalString(r['changedAt'], 'changedAt'),
    changedBy: asOptionalString(r['changedBy'], 'changedBy'),
    reason: asOptionalString(r['reason'], 'reason'),
  };
}

export function fetchBooksSettings(options: ApiCallOptions = {}): Promise<ApiResult<BooksSettings>> {
  return apiQuery('books.settings', undefined, (json) => mapSettings(json, 'books.settings'), options);
}

export function setPurchaseTaxCapture(
  input: SetPurchaseTaxCaptureInput,
  options: ApiCallOptions = {},
): Promise<ApiResult<BooksSettings>> {
  const bad = guard(setPurchaseTaxCaptureInput, 'books.setPurchaseTaxCapture', input);
  if (bad !== null) return Promise.resolve(bad);
  return apiMutate(
    'books.setPurchaseTaxCapture',
    input,
    (json) => mapSettings(json, 'books.setPurchaseTaxCapture'),
    options,
  );
}

// ===========================================================================
// GROUP B — documents the ledger mostly works out (0041)
//
// Each document is PRE-FILLED by a query; its write carries only what a person
// must supply. Where the write also carries a figure the person was SHOWN
// (the tax net, the allowance, the chart fingerprint), the server re-derives
// it and refuses with LEDGER_MOVED / CHART_CHANGED if it moved underneath them.
// All of it is online accounting, refused offline with nothing queued.
// ===========================================================================


/** What happened when the document was handed to the ledger, straight after it was recorded. */
export interface PostingOutcome {
  readonly status: 'posted' | 'duplicate' | 'exception' | 'pending';
  readonly journalEntryId: string | null;
  readonly errorCode: string | null;
  readonly detail: string | null;
}

function mapPosting(json: unknown, what: string): PostingOutcome {
  const r = asRecord(json, what);
  const status = asString(r['status'], `${what}.status`);
  if (status !== 'posted' && status !== 'duplicate' && status !== 'exception' && status !== 'pending') {
    throw new ApiShapeError(`${what}.status: unexpected ${status}`);
  }
  return {
    status,
    journalEntryId: asOptionalString(r['journalEntryId'], `${what}.journalEntryId`),
    errorCode: asOptionalString(r['errorCode'], `${what}.errorCode`),
    detail: asOptionalString(r['detail'], `${what}.detail`),
  };
}

/** Every Group B write answers with its own ids and figures plus `posting`; the form needs the posting. */
export interface Recorded {
  readonly id: string;
  readonly posting: PostingOutcome | null;
}

function mapRecorded(idField: string) {
  return (json: unknown, what: string): Recorded => {
    const r = asRecord(json, what);
    return {
      id: asString(r[idField], `${what}.${idField}`),
      posting: r['posting'] === undefined || r['posting'] === null ? null : mapPosting(r['posting'], `${what}.posting`),
    };
  };
}

function mutate<I>(
  path: string,
  schema: Parameters<typeof guard>[0],
  input: I,
  idField: string,
  options: ApiCallOptions,
): Promise<ApiResult<Recorded>> {
  const bad = guard(schema, path, input);
  if (bad !== null) return Promise.resolve(bad);
  const map = mapRecorded(idField);
  return apiMutate(path, input, (json) => map(json, path), options);
}

const optionalStr = (v: unknown, what: string): string | null => asOptionalString(v, what);

// ── Policy ──────────────────────────────────────────────────────────────────

export interface BooksPolicy {
  readonly id: string;
  readonly costingMethod: string | null;
  readonly landedCostAllocation: string | null;
  readonly creditLoss: { readonly bandDays: readonly number[]; readonly ratesBp: readonly number[] } | null;
  readonly note: string | null;
  readonly confirmedBy: string | null;
  readonly confirmedAt: string | null;
  readonly createdAt: string;
}

export interface BooksPolicyState {
  readonly policy: BooksPolicy | null;
  readonly costingInForce: boolean;
  readonly landedCostsInForce: boolean;
  readonly allowanceInForce: boolean;
  readonly defaultBandDays: readonly number[];
}

function counts(v: unknown, what: string): number[] {
  return asArray(v, what).map((x, i) => asCount(x, `${what}[${i}]`));
}

function mapPolicyState(json: unknown, what: string): BooksPolicyState {
  const r = asRecord(json, what);
  const raw = r['policy'];
  let policy: BooksPolicy | null = null;
  if (raw !== null && raw !== undefined) {
    const p = asRecord(raw, `${what}.policy`);
    const cl = p['creditLoss'];
    policy = {
      id: asString(p['id'], 'policy.id'),
      costingMethod: optionalStr(p['costingMethod'], 'policy.costingMethod'),
      landedCostAllocation: optionalStr(p['landedCostAllocation'], 'policy.landedCostAllocation'),
      creditLoss: cl === null || cl === undefined
        ? null
        : {
            bandDays: counts(asRecord(cl, 'policy.creditLoss')['bandDays'], 'policy.creditLoss.bandDays'),
            ratesBp: counts(asRecord(cl, 'policy.creditLoss')['ratesBp'], 'policy.creditLoss.ratesBp'),
          },
      note: optionalStr(p['note'], 'policy.note'),
      confirmedBy: optionalStr(p['confirmedBy'], 'policy.confirmedBy'),
      confirmedAt: optionalStr(p['confirmedAt'], 'policy.confirmedAt'),
      createdAt: asString(p['createdAt'], 'policy.createdAt'),
    };
  }
  return {
    policy,
    costingInForce: asBoolean(r['costingInForce'], 'costingInForce'),
    landedCostsInForce: asBoolean(r['landedCostsInForce'], 'landedCostsInForce'),
    allowanceInForce: asBoolean(r['allowanceInForce'], 'allowanceInForce'),
    defaultBandDays: counts(r['defaultBandDays'], 'defaultBandDays'),
  };
}

export function fetchBooksPolicy(options: ApiCallOptions = {}): Promise<ApiResult<BooksPolicyState>> {
  return apiQuery('books.policy', undefined, (json) => mapPolicyState(json, 'books.policy'), options);
}

export function proposeBooksPolicy(input: ProposeBooksPolicyInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.proposePolicy', proposeBooksPolicyInput, input, 'policyId', options);
}

export function confirmBooksPolicy(input: ConfirmBooksPolicyInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.confirmPolicy', confirmBooksPolicyInput, input, 'policyId', options);
}

// ── Chart approval ──────────────────────────────────────────────────────────

export interface ChartAccount {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly accountType: string;
  readonly reportLineKey: string;
  readonly isActive: boolean;
  readonly roles: readonly string[];
}

export interface StatementLineDef {
  readonly code: string;
  readonly section: string;
  readonly term: string | null;
  readonly label: string;
}

export interface ChartState {
  readonly status: 'none' | 'approved' | 'stale';
  readonly fingerprint: string;
  readonly accountCount: number;
  readonly mappingCount: number;
  readonly approval: {
    readonly approverName: string;
    readonly qualification: string;
    readonly approvedAt: string;
    readonly fingerprint: string;
  } | null;
  readonly statementLines: readonly StatementLineDef[];
  readonly accounts: readonly ChartAccount[];
}

function mapChart(json: unknown, what: string): ChartState {
  const r = asRecord(json, what);
  const status = asString(r['status'], 'status');
  if (status !== 'none' && status !== 'approved' && status !== 'stale') throw new ApiShapeError(`${what}.status: unexpected ${status}`);
  const ap = r['approval'];
  return {
    status,
    fingerprint: asString(r['fingerprint'], 'fingerprint'),
    accountCount: asCount(r['accountCount'], 'accountCount'),
    mappingCount: asCount(r['mappingCount'], 'mappingCount'),
    approval: ap === null || ap === undefined ? null : (() => {
      const a = asRecord(ap, 'approval');
      return {
        approverName: asString(a['approverName'], 'approval.approverName'),
        qualification: asString(a['qualification'], 'approval.qualification'),
        approvedAt: asString(a['approvedAt'], 'approval.approvedAt'),
        fingerprint: asString(a['fingerprint'], 'approval.fingerprint'),
      };
    })(),
    statementLines: asArray(r['statementLines'], 'statementLines').map((x, i) => {
      const l = asRecord(x, `statementLines[${i}]`);
      return {
        code: asString(l['code'], 'code'), section: asString(l['section'], 'section'),
        term: optionalStr(l['term'], 'term'), label: asString(l['label'], 'label'),
      };
    }),
    accounts: asArray(r['accounts'], 'accounts').map((x, i) => {
      const a = asRecord(x, `accounts[${i}]`);
      return {
        id: asString(a['id'], 'id'), code: asString(a['code'], 'code'), name: asString(a['name'], 'name'),
        accountType: asString(a['accountType'], 'accountType'), reportLineKey: asString(a['reportLineKey'], 'reportLineKey'),
        isActive: asBoolean(a['isActive'], 'isActive'),
        roles: asArray(a['roles'], 'roles').map((y, j) => asString(y, `roles[${j}]`)),
      };
    }),
  };
}

export function fetchChart(options: ApiCallOptions = {}): Promise<ApiResult<ChartState>> {
  return apiQuery('books.chart', undefined, (json) => mapChart(json, 'books.chart'), options);
}

export function approveChart(input: ApproveChartInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.approveChart', approveChartInput, input, 'approvalId', options);
}

// ── Payroll payments ────────────────────────────────────────────────────────

export interface PayrollLiabilityOwed {
  readonly liability: string;
  readonly owedMinor: MinorUnits;
  readonly payment: { readonly paidOn: string; readonly reference: string; readonly amountMinor: MinorUnits } | null;
}

export interface PayPeriodOwed {
  readonly id: string;
  readonly code: string;
  readonly startsOn: string;
  readonly endsOn: string;
  readonly status: string;
  readonly liabilities: readonly PayrollLiabilityOwed[];
}

export interface PayrollOwed {
  readonly periods: readonly PayPeriodOwed[];
  readonly rootLocationId: string | null;
}

function mapPayrollOwed(json: unknown, what: string): PayrollOwed {
  const r = asRecord(json, what);
  return {
    rootLocationId: optionalStr(r['rootLocationId'], 'rootLocationId'),
    periods: asArray(r['periods'], 'periods').map((x, i) => {
      const p = asRecord(x, `periods[${i}]`);
      return {
        id: asString(p['id'], 'id'), code: asString(p['code'], 'code'),
        startsOn: asString(p['startsOn'], 'startsOn'), endsOn: asString(p['endsOn'], 'endsOn'),
        status: asString(p['status'], 'status'),
        liabilities: asArray(p['liabilities'], 'liabilities').map((y, j) => {
          const l = asRecord(y, `liabilities[${j}]`);
          const pay = l['payment'];
          return {
            liability: asString(l['liability'], 'liability'),
            owedMinor: asScaled(l['owedMinor'], 'owedMinor'),
            payment: pay === null || pay === undefined ? null : (() => {
              const q = asRecord(pay, 'payment');
              return {
                paidOn: asString(q['paidOn'], 'paidOn'), reference: asString(q['reference'], 'reference'),
                amountMinor: asScaled(q['amountMinor'], 'amountMinor'),
              };
            })(),
          };
        }),
      };
    }),
  };
}

export function fetchPayrollOwed(options: ApiCallOptions = {}): Promise<ApiResult<PayrollOwed>> {
  return apiQuery('books.payrollOwed', {}, (json) => mapPayrollOwed(json, 'books.payrollOwed'), options);
}

export function recordPayrollPayment(input: RecordPayrollPaymentInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordPayrollPayment', recordPayrollPaymentInput, input, 'paymentId', options);
}

// ── Tax settlement ──────────────────────────────────────────────────────────

export interface TaxProposal {
  readonly rootLocationId: string | null;
  readonly throughDate: string;
  readonly lastThroughDate: string | null;
  readonly outputMinor: MinorUnits;
  readonly inputMinor: MinorUnits;
  readonly netMinor: MinorUnits;
}

function mapTaxProposal(json: unknown, what: string): TaxProposal {
  const r = asRecord(json, what);
  return {
    rootLocationId: optionalStr(r['rootLocationId'], 'rootLocationId'),
    throughDate: asString(r['throughDate'], 'throughDate'),
    lastThroughDate: optionalStr(r['lastThroughDate'], 'lastThroughDate'),
    outputMinor: asScaled(r['outputMinor'], 'outputMinor'),
    inputMinor: asScaled(r['inputMinor'], 'inputMinor'),
    netMinor: asScaled(r['netMinor'], 'netMinor'),
  };
}

export function fetchTaxProposal(throughDate: string, options: ApiCallOptions = {}): Promise<ApiResult<TaxProposal>> {
  return apiQuery('books.taxProposal', { throughDate }, (json) => mapTaxProposal(json, 'books.taxProposal'), options);
}

export function recordTaxSettlement(input: RecordTaxSettlementInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordTaxSettlement', recordTaxSettlementInput, input, 'settlementId', options);
}

// ── Credit-loss allowance ───────────────────────────────────────────────────

export interface AllowancePreview {
  readonly inForce: boolean;
  readonly reason: string | null;
  readonly bands: readonly { readonly label: string; readonly outstandingMinor: MinorUnits; readonly rateBp: number }[];
  readonly requiredMinor: MinorUnits | null;
  readonly currentMinor: MinorUnits;
  readonly lastAsAt: string | null;
  readonly deltaMinor: MinorUnits | null;
}

function mapAllowance(json: unknown, what: string): AllowancePreview {
  const r = asRecord(json, what);
  return {
    inForce: asBoolean(r['inForce'], 'inForce'),
    reason: optionalStr(r['reason'], 'reason'),
    bands: asArray(r['bands'], 'bands').map((x, i) => {
      const b = asRecord(x, `bands[${i}]`);
      return {
        label: asString(b['label'], 'label'),
        outstandingMinor: asScaled(b['outstandingMinor'], 'outstandingMinor'),
        rateBp: asCount(b['rateBp'], 'rateBp'),
      };
    }),
    requiredMinor: asOptionalScaled(r['requiredMinor'], 'requiredMinor'),
    currentMinor: asScaled(r['currentMinor'], 'currentMinor'),
    lastAsAt: optionalStr(r['lastAsAt'], 'lastAsAt'),
    deltaMinor: asOptionalScaled(r['deltaMinor'], 'deltaMinor'),
  };
}

export function fetchAllowancePreview(asAt: string, options: ApiCallOptions = {}): Promise<ApiResult<AllowancePreview>> {
  return apiQuery('books.allowancePreview', { asAt }, (json) => mapAllowance(json, 'books.allowancePreview'), options);
}

export function runAllowance(input: RunAllowanceInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.runAllowance', runAllowanceInput, input, 'runId', options);
}

// ── Supplier invoices ───────────────────────────────────────────────────────

export interface InvoiceSupplier {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly paymentTermsDays: number;
  readonly uninvoicedReceipts: number;
}

export interface InvoiceableReceipt {
  readonly id: string;
  readonly locationId: string;
  readonly businessDate: string;
  readonly supplierInvoiceRef: string | null;
  readonly netMinor: MinorUnits;
  readonly taxMinor: MinorUnits;
  readonly grniMinor: MinorUnits;
}

export interface InvoiceTaxCode {
  readonly code: string;
  readonly name: string;
  readonly inputDeductible: boolean;
}

/**
 * Stock recorded as received straight on the stock ledger — no goods receipt,
 * so no supplier. Any supplier's invoice may bill it. `grniMinor` is null while
 * it has no cost and has not yet posted at the average: it cannot be billed yet.
 */
export interface UnbilledDirectReceipt {
  readonly id: string;
  readonly locationId: string;
  readonly productId: string;
  readonly productName: string;
  readonly businessDate: string;
  readonly qty: bigint;
  readonly qtyScale: number;
  readonly grniMinor: MinorUnits | null;
}

export interface SupplierInvoiceDraft {
  /** The business's own tax codes — present once a supplier is chosen. */
  readonly taxCodes: readonly InvoiceTaxCode[];
  readonly suppliers: readonly InvoiceSupplier[];
  readonly supplier: Omit<InvoiceSupplier, 'uninvoicedReceipts'> | null;
  readonly receipts: readonly InvoiceableReceipt[];
  /** How many direct receipts wait for an invoice — on the supplier list only. */
  readonly directReceipts: number;
  /** The direct receipts themselves — once a supplier is chosen. */
  readonly unbilledDirectReceipts: readonly UnbilledDirectReceipt[];
}

function mapInvoiceDraft(json: unknown, what: string): SupplierInvoiceDraft {
  const r = asRecord(json, what);
  const s = r['supplier'];
  return {
    taxCodes: asArray(r['taxCodes'] ?? [], 'taxCodes').map((x, i) => {
      const v = asRecord(x, `taxCodes[${i}]`);
      return {
        code: asString(v['code'], 'code'), name: asString(v['name'], 'name'),
        inputDeductible: asBoolean(v['inputDeductible'], 'inputDeductible'),
      };
    }),
    suppliers: asArray(r['suppliers'], 'suppliers').map((x, i) => {
      const v = asRecord(x, `suppliers[${i}]`);
      return {
        id: asString(v['id'], 'id'), code: asString(v['code'], 'code'), name: asString(v['name'], 'name'),
        paymentTermsDays: asCount(v['paymentTermsDays'], 'paymentTermsDays'),
        uninvoicedReceipts: asCount(v['uninvoicedReceipts'], 'uninvoicedReceipts'),
      };
    }),
    supplier: s === null || s === undefined ? null : (() => {
      const v = asRecord(s, 'supplier');
      return {
        id: asString(v['id'], 'id'), code: asString(v['code'], 'code'), name: asString(v['name'], 'name'),
        paymentTermsDays: asCount(v['paymentTermsDays'], 'paymentTermsDays'),
      };
    })(),
    receipts: asArray(r['receipts'], 'receipts').map((x, i) => {
      const v = asRecord(x, `receipts[${i}]`);
      return {
        id: asString(v['id'], 'id'), locationId: asString(v['locationId'], 'locationId'),
        businessDate: asString(v['businessDate'], 'businessDate'),
        supplierInvoiceRef: optionalStr(v['supplierInvoiceRef'], 'supplierInvoiceRef'),
        netMinor: asScaled(v['netMinor'], 'netMinor'), taxMinor: asScaled(v['taxMinor'], 'taxMinor'),
        grniMinor: asScaled(v['grniMinor'], 'grniMinor'),
      };
    }),
    // Absent from servers older than direct-receipt billing: none to offer.
    directReceipts: r['directReceipts'] === undefined ? 0 : asCount(r['directReceipts'], 'directReceipts'),
    unbilledDirectReceipts: asArray(r['unbilledDirectReceipts'] ?? [], 'unbilledDirectReceipts').map((x, i) => {
      const v = asRecord(x, `unbilledDirectReceipts[${i}]`);
      const productId = asString(v['productId'], 'productId');
      return {
        id: asString(v['id'], 'id'), locationId: asString(v['locationId'], 'locationId'), productId,
        productName: asOptionalString(v['productName'], 'productName') ?? productId,
        businessDate: asString(v['businessDate'], 'businessDate'),
        qty: asScaled(v['qty'], 'qty'), qtyScale: asCount(v['qtyScale'], 'qtyScale'),
        grniMinor: asOptionalScaled(v['grniMinor'], 'grniMinor'),
      };
    }),
  };
}

export function fetchSupplierInvoiceDraft(
  supplierId: string | null,
  options: ApiCallOptions = {},
): Promise<ApiResult<SupplierInvoiceDraft>> {
  return apiQuery(
    'books.supplierInvoiceDraft',
    supplierId === null ? {} : { supplierId },
    (json) => mapInvoiceDraft(json, 'books.supplierInvoiceDraft'),
    options,
  );
}

export function recordSupplierInvoice(input: RecordSupplierInvoiceInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordSupplierInvoice', recordSupplierInvoiceInput, input, 'invoiceId', options);
}

// ── Landed costs ────────────────────────────────────────────────────────────

export interface LandedCostReceiptChoice {
  readonly id: string;
  readonly businessDate: string;
  readonly supplierName: string;
  readonly netMinor: MinorUnits;
  readonly landedMinor: MinorUnits;
}

export interface LandedCostReceiptDetail {
  readonly id: string;
  readonly businessDate: string;
  readonly suggestedFreightMinor: MinorUnits;
  readonly lineCount: number;
  readonly netMinor: MinorUnits;
  readonly landed: readonly { readonly kind: string; readonly amountMinor: MinorUnits; readonly incurredOn: string }[];
}

export interface LandedCostDraft {
  readonly receipts: readonly LandedCostReceiptChoice[];
  readonly receipt: LandedCostReceiptDetail | null;
}

function mapLandedDraft(json: unknown, what: string): LandedCostDraft {
  const r = asRecord(json, what);
  const d = r['receipt'];
  return {
    receipts: asArray(r['receipts'], 'receipts').map((x, i) => {
      const v = asRecord(x, `receipts[${i}]`);
      return {
        id: asString(v['id'], 'id'), businessDate: asString(v['businessDate'], 'businessDate'),
        supplierName: asString(v['supplierName'], 'supplierName'),
        netMinor: asScaled(v['netMinor'], 'netMinor'), landedMinor: asScaled(v['landedMinor'], 'landedMinor'),
      };
    }),
    receipt: d === null || d === undefined ? null : (() => {
      const v = asRecord(d, 'receipt');
      const lines = asArray(v['lines'], 'lines').map((x, i) => asScaled(asRecord(x, `lines[${i}]`)['netMinor'], 'netMinor'));
      return {
        id: asString(v['id'], 'id'),
        businessDate: asString(v['businessDate'], 'businessDate'),
        suggestedFreightMinor: asScaled(v['suggestedFreightMinor'], 'suggestedFreightMinor'),
        lineCount: lines.length,
        netMinor: lines.reduce((a, b) => a + b, 0n),
        landed: asArray(v['landed'], 'landed').map((x, i) => {
          const l = asRecord(x, `landed[${i}]`);
          return {
            kind: asString(l['kind'], 'kind'), amountMinor: asScaled(l['amountMinor'], 'amountMinor'),
            incurredOn: asString(l['incurredOn'], 'incurredOn'),
          };
        }),
      };
    })(),
  };
}

export function fetchLandedCostDraft(
  goodsReceiptId: string | null,
  options: ApiCallOptions = {},
): Promise<ApiResult<LandedCostDraft>> {
  return apiQuery(
    'books.landedCostDraft',
    goodsReceiptId === null ? {} : { goodsReceiptId },
    (json) => mapLandedDraft(json, 'books.landedCostDraft'),
    options,
  );
}

export function recordLandedCost(input: RecordLandedCostInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordLandedCost', recordLandedCostInput, input, 'landedCostId', options);
}

// ── The opening position ────────────────────────────────────────────────────

export interface OpeningDraft {
  readonly recorded: { readonly asAt: string; readonly statedCapitalMinor: MinorUnits; readonly retainedEarningsMinor: MinorUnits } | null;
  readonly rootLocationId: string | null;
  readonly stockMinor: MinorUnits;
  readonly cashMinor: MinorUnits;
  readonly uncostedStockLines: number; // lint-money-ignore — a count of stock lines, not minor units
  readonly derivedNetMinor: MinorUnits;
  readonly accounts: readonly { readonly id: string; readonly code: string; readonly name: string; readonly accountType: string }[];
  /** Where an opening receivable or payable can sit (0043). */
  readonly locations: readonly OpeningParty[];
  /** Customers with a credit account: an opening balance opens their credit ledger (0043). */
  readonly customers: readonly OpeningParty[];
  readonly suppliers: readonly OpeningParty[];
}

export interface OpeningParty {
  readonly id: string;
  readonly code: string;
  readonly name: string;
}

function mapParties(v: unknown, what: string): OpeningParty[] {
  // Absent on a server older than 0043: nothing to offer, not a broken screen.
  if (v === undefined) return [];
  return asArray(v, what).map((x, i) => {
    const p = asRecord(x, `${what}[${i}]`);
    return { id: asString(p['id'], 'id'), code: asString(p['code'], 'code'), name: asString(p['name'], 'name') };
  });
}

function mapOpening(json: unknown, what: string): OpeningDraft {
  const r = asRecord(json, what);
  const rec = r['recorded'];
  const sum = (key: string, field: string): bigint =>
    asArray(r[key], key).reduce<bigint>((a, x, i) => a + asScaled(asRecord(x, `${key}[${i}]`)[field], field), 0n);
  return {
    recorded: rec === null || rec === undefined ? null : (() => {
      const v = asRecord(rec, 'recorded');
      return {
        asAt: asString(v['asAt'], 'asAt'),
        statedCapitalMinor: asScaled(v['statedCapitalMinor'], 'statedCapitalMinor'),
        retainedEarningsMinor: asScaled(v['retainedEarningsMinor'], 'retainedEarningsMinor'),
      };
    })(),
    rootLocationId: optionalStr(r['rootLocationId'], 'rootLocationId'),
    stockMinor: sum('stock', 'valueMinor'),
    cashMinor: sum('cash', 'balanceMinor'),
    uncostedStockLines: asCount(r['uncostedStockLines'], 'uncostedStockLines'),
    derivedNetMinor: asScaled(r['derivedNetMinor'], 'derivedNetMinor'),
    accounts: asArray(r['accounts'], 'accounts').map((x, i) => {
      const a = asRecord(x, `accounts[${i}]`);
      return {
        id: asString(a['id'], 'id'), code: asString(a['code'], 'code'), name: asString(a['name'], 'name'),
        accountType: asString(a['accountType'], 'accountType'),
      };
    }),
    locations: mapParties(r['locations'], 'locations'),
    customers: mapParties(r['customers'], 'customers'),
    suppliers: mapParties(r['suppliers'], 'suppliers'),
  };
}

export function fetchOpeningDraft(options: ApiCallOptions = {}): Promise<ApiResult<OpeningDraft>> {
  return apiQuery('books.openingDraft', undefined, (json) => mapOpening(json, 'books.openingDraft'), options);
}

export function recordOpeningBalance(input: RecordOpeningBalanceInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordOpeningBalance', recordOpeningBalanceInput, input, 'openingId', options);
}


// ===========================================================================
// GROUP C (0042) — documents only a person can supply
// ===========================================================================

const str = (r: Record<string, unknown>, k: string): string => asString(r[k], k);
const optStr = (r: Record<string, unknown>, k: string): string | null => asOptionalString(r[k], k);
const minor = (r: Record<string, unknown>, k: string): MinorUnits => asScaled(r[k], k);
const rows = <T>(v: unknown, what: string, map: (r: Record<string, unknown>) => T): T[] =>
  asArray(v, what).map((x, i) => map(asRecord(x, `${what}[${i}]`)));

/** Whether a listed document has posted: a journal entry, an open exception, or not yet. */
export type ListedPosting = 'posted' | 'exception' | 'pending';
function listedPosting(r: Record<string, unknown>): ListedPosting {
  const v = asString(r['posting'], 'posting');
  if (v !== 'posted' && v !== 'exception' && v !== 'pending') throw new ApiShapeError(`posting: unexpected ${v}`);
  return v;
}

export interface JournalAccount {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly type: string;
  /** A control account is kept by its own records; it takes no manual journal. */
  readonly control: string | null;
}
const mapAccounts = (v: unknown): JournalAccount[] =>
  rows(v, 'accounts', (a) => ({ id: str(a, 'id'), code: str(a, 'code'), name: str(a, 'name'), type: str(a, 'type'), control: optStr(a, 'control') }));

export interface NamedLocation {
  readonly id: string;
  readonly name: string;
}
const mapLocations = (v: unknown): NamedLocation[] => rows(v, 'locations', (l) => ({ id: str(l, 'id'), name: str(l, 'name') }));

// ── Supplier payments ───────────────────────────────────────────────────────

export interface OpenInvoiceRow {
  readonly id: string;
  readonly invoiceRef: string;
  readonly invoiceDate: string;
  readonly dueDate: string | null;
  readonly locationId: string;
  readonly totalMinor: MinorUnits;
  readonly outstandingMinor: MinorUnits;
}
const mapOpenInvoices = (v: unknown): OpenInvoiceRow[] =>
  rows(v, 'invoices', (i) => ({
    id: str(i, 'id'), invoiceRef: str(i, 'invoiceRef'), invoiceDate: str(i, 'invoiceDate'), dueDate: optStr(i, 'dueDate'),
    locationId: str(i, 'locationId'), totalMinor: minor(i, 'totalMinor'), outstandingMinor: minor(i, 'outstandingMinor'),
  }));

export interface SupplierPaymentDraft {
  readonly suppliers: readonly { readonly id: string; readonly name: string; readonly openMinor: MinorUnits }[];
  readonly invoices: readonly OpenInvoiceRow[];
  readonly landedCosts: readonly {
    readonly id: string; readonly kind: string; readonly payee: string | null; readonly reference: string | null;
    readonly incurredOn: string; readonly locationId: string; readonly amountMinor: MinorUnits; readonly outstandingMinor: MinorUnits;
  }[];
  readonly rootLocationId: string | null;
}

export function fetchSupplierPaymentDraft(supplierId: string | null, options: ApiCallOptions = {}): Promise<ApiResult<SupplierPaymentDraft>> {
  return apiQuery('books.supplierPaymentDraft', supplierId === null ? {} : { supplierId }, (json) => {
    const r = asRecord(json, 'books.supplierPaymentDraft');
    return {
      suppliers: rows(r['suppliers'], 'suppliers', (x) => ({ id: str(x, 'id'), name: str(x, 'name'), openMinor: minor(x, 'openMinor') })),
      invoices: mapOpenInvoices(r['invoices']),
      landedCosts: rows(r['landedCosts'], 'landedCosts', (x) => ({
        id: str(x, 'id'), kind: str(x, 'kind'), payee: optStr(x, 'payee'), reference: optStr(x, 'reference'),
        incurredOn: str(x, 'incurredOn'), locationId: str(x, 'locationId'), amountMinor: minor(x, 'amountMinor'),
        outstandingMinor: minor(x, 'outstandingMinor'),
      })),
      rootLocationId: optStr(r, 'rootLocationId'),
    };
  }, options);
}

export function recordSupplierPayment(input: RecordSupplierPaymentInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordSupplierPayment', recordSupplierPaymentInput, input, 'paymentId', options);
}

// ── Debit notes ─────────────────────────────────────────────────────────────

export interface ReturnedStock {
  readonly movementId: string;
  readonly locationId: string;
  readonly productName: string;
  /** Scaled quantity (negative: it left), with its scale. */
  readonly qtyDelta: string;
  readonly qtyScale: number;
  readonly businessDate: string;
}

export interface PurchaseReturnDraft {
  readonly returns: readonly ReturnedStock[];
  readonly invoices: readonly OpenInvoiceRow[];
  readonly taxCodes: readonly { readonly code: string; readonly inputDeductible: boolean }[];
}

export function fetchPurchaseReturnDraft(supplierId: string | null, options: ApiCallOptions = {}): Promise<ApiResult<PurchaseReturnDraft>> {
  return apiQuery('books.purchaseReturnDraft', supplierId === null ? {} : { supplierId }, (json) => {
    const r = asRecord(json, 'books.purchaseReturnDraft');
    return {
      returns: rows(r['returns'], 'returns', (x) => ({
        movementId: str(x, 'movementId'), locationId: str(x, 'locationId'), productName: str(x, 'productName'),
        qtyDelta: str(x, 'qtyDelta'), qtyScale: asCount(x['qtyScale'], 'qtyScale'), businessDate: str(x, 'businessDate'),
      })),
      invoices: mapOpenInvoices(r['invoices']),
      taxCodes: rows(r['taxCodes'], 'taxCodes', (x) => ({ code: str(x, 'code'), inputDeductible: asBoolean(x['inputDeductible'], 'inputDeductible') })),
    };
  }, options);
}

export function recordPurchaseReturn(input: RecordPurchaseReturnInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordPurchaseReturn', recordPurchaseReturnInput, input, 'returnId', options);
}

// ── The asset register ──────────────────────────────────────────────────────

export interface AssetClass {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly costAccountId: string;
  readonly accumulatedAccountId: string;
  readonly expenseAccountId: string;
  readonly usefulLifeMonths: number;
}

export interface RegisteredAsset {
  readonly id: string;
  readonly classId: string;
  readonly tag: string;
  readonly name: string;
  readonly locationId: string;
  readonly acquiredOn: string;
  readonly availableOn: string;
  readonly costMinor: MinorUnits;
  readonly residualMinor: MinorUnits;
  readonly usefulLifeMonths: number;
  readonly accumulatedMinor: MinorUnits;
  readonly carryingMinor: MinorUnits;
  readonly disposedOn: string | null;
  readonly posting: ListedPosting;
}

export interface AssetRegister {
  readonly classes: readonly AssetClass[];
  readonly assets: readonly RegisteredAsset[];
  readonly accounts: readonly JournalAccount[];
  readonly locations: readonly NamedLocation[];
  readonly lastRunThrough: string | null;
  readonly rootLocationId: string | null;
}

export function fetchAssetRegister(options: ApiCallOptions = {}): Promise<ApiResult<AssetRegister>> {
  return apiQuery('books.assetRegister', undefined, (json) => {
    const r = asRecord(json, 'books.assetRegister');
    return {
      classes: rows(r['classes'], 'classes', (c) => ({
        id: str(c, 'id'), code: str(c, 'code'), name: str(c, 'name'), costAccountId: str(c, 'costAccountId'),
        accumulatedAccountId: str(c, 'accumulatedAccountId'), expenseAccountId: str(c, 'expenseAccountId'),
        usefulLifeMonths: asCount(c['usefulLifeMonths'], 'usefulLifeMonths'),
      })),
      assets: rows(r['assets'], 'assets', (a) => ({
        id: str(a, 'id'), classId: str(a, 'classId'), tag: str(a, 'tag'), name: str(a, 'name'), locationId: str(a, 'locationId'),
        acquiredOn: str(a, 'acquiredOn'), availableOn: str(a, 'availableOn'), costMinor: minor(a, 'costMinor'),
        residualMinor: minor(a, 'residualMinor'), usefulLifeMonths: asCount(a['usefulLifeMonths'], 'usefulLifeMonths'),
        accumulatedMinor: minor(a, 'accumulatedMinor'), carryingMinor: minor(a, 'carryingMinor'),
        disposedOn: optStr(a, 'disposedOn'), posting: listedPosting(a),
      })),
      accounts: mapAccounts(r['accounts']),
      locations: mapLocations(r['locations']),
      lastRunThrough: optStr(r, 'lastRunThrough'),
      rootLocationId: optStr(r, 'rootLocationId'),
    };
  }, options);
}

export interface DepreciationPreview {
  readonly throughDate: string;
  readonly lastRunThrough: string | null;
  readonly lines: readonly { readonly assetId: string; readonly tag: string; readonly name: string; readonly amountMinor: MinorUnits }[];
  readonly totalMinor: MinorUnits;
}

export function fetchDepreciationPreview(throughDate: string, options: ApiCallOptions = {}): Promise<ApiResult<DepreciationPreview>> {
  return apiQuery('books.depreciationPreview', { throughDate }, (json) => {
    const r = asRecord(json, 'books.depreciationPreview');
    return {
      throughDate: str(r, 'throughDate'),
      lastRunThrough: optStr(r, 'lastRunThrough'),
      lines: rows(r['lines'], 'lines', (l) => ({ assetId: str(l, 'assetId'), tag: str(l, 'tag'), name: str(l, 'name'), amountMinor: minor(l, 'amountMinor') })),
      totalMinor: minor(r, 'totalMinor'),
    };
  }, options);
}

export function createAssetClass(input: CreateAssetClassInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.createAssetClass', createAssetClassInput, input, 'classId', options);
}
export function recordFixedAsset(input: RecordFixedAssetInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordFixedAsset', recordFixedAssetInput, input, 'assetId', options);
}
export function runDepreciation(input: RunDepreciationInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.runDepreciation', runDepreciationInput, input, 'runId', options);
}
export function disposeFixedAsset(input: DisposeFixedAssetInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.disposeFixedAsset', disposeFixedAssetInput, input, 'disposalId', options);
}

// ── Loans ───────────────────────────────────────────────────────────────────

export interface LoanView {
  readonly id: string;
  readonly lender: string;
  readonly reference: string;
  readonly receivedOn: string;
  readonly principalMinor: MinorUnits;
  readonly repaidPrincipalMinor: MinorUnits;
  readonly interestPaidMinor: MinorUnits;
  readonly outstandingMinor: MinorUnits;
  /** Principal falling due within twelve months, from the schedule. */
  readonly currentPortionMinor: MinorUnits;
  readonly schedule: readonly { readonly dueOn: string; readonly principalMinor: MinorUnits; readonly interestMinor: MinorUnits }[];
  readonly posting: ListedPosting;
}

export interface Loans {
  readonly asAt: string;
  readonly loans: readonly LoanView[];
  readonly rootLocationId: string | null;
}

export function fetchLoans(options: ApiCallOptions = {}): Promise<ApiResult<Loans>> {
  return apiQuery('books.loans', undefined, (json) => {
    const r = asRecord(json, 'books.loans');
    return {
      asAt: str(r, 'asAt'),
      loans: rows(r['loans'], 'loans', (l) => ({
        id: str(l, 'id'), lender: str(l, 'lender'), reference: str(l, 'reference'), receivedOn: str(l, 'receivedOn'),
        principalMinor: minor(l, 'principalMinor'), repaidPrincipalMinor: minor(l, 'repaidPrincipalMinor'),
        interestPaidMinor: minor(l, 'interestPaidMinor'), outstandingMinor: minor(l, 'outstandingMinor'),
        currentPortionMinor: minor(l, 'currentPortionMinor'),
        schedule: rows(l['schedule'], 'schedule', (s) => ({ dueOn: str(s, 'dueOn'), principalMinor: minor(s, 'principalMinor'), interestMinor: minor(s, 'interestMinor') })),
        posting: listedPosting(l),
      })),
      rootLocationId: optStr(r, 'rootLocationId'),
    };
  }, options);
}

export function recordLoan(input: RecordLoanInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordLoan', recordLoanInput, input, 'loanId', options);
}
export function recordLoanRepayment(input: RecordLoanRepaymentInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordLoanRepayment', recordLoanRepaymentInput, input, 'repaymentId', options);
}

// ── Equity ──────────────────────────────────────────────────────────────────

export interface EquityEventView {
  readonly id: string;
  readonly kind: string;
  readonly occurredOn: string;
  readonly amountMinor: MinorUnits;
  readonly paidFrom: string | null;
  readonly reference: string;
  readonly posting: ListedPosting;
}

export interface EquityEvents {
  readonly events: readonly EquityEventView[];
  readonly dividendsOwedMinor: MinorUnits;
  readonly rootLocationId: string | null;
}

export function fetchEquityEvents(options: ApiCallOptions = {}): Promise<ApiResult<EquityEvents>> {
  return apiQuery('books.equityEvents', undefined, (json) => {
    const r = asRecord(json, 'books.equityEvents');
    return {
      events: rows(r['events'], 'events', (e) => ({
        id: str(e, 'id'), kind: str(e, 'kind'), occurredOn: str(e, 'occurredOn'), amountMinor: minor(e, 'amountMinor'),
        paidFrom: optStr(e, 'paidFrom'), reference: str(e, 'reference'), posting: listedPosting(e),
      })),
      dividendsOwedMinor: minor(r, 'dividendsOwedMinor'),
      rootLocationId: optStr(r, 'rootLocationId'),
    };
  }, options);
}

export function recordEquityEvent(input: RecordEquityEventInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordEquityEvent', recordEquityEventInput, input, 'eventId', options);
}

// ── Manual journals ─────────────────────────────────────────────────────────

export interface ManualJournalView {
  readonly id: string;
  readonly journalDate: string;
  readonly reference: string;
  readonly reason: string;
  readonly posting: ListedPosting;
  readonly lines: readonly {
    readonly lineNo: number; readonly accountId: string; readonly locationId: string;
    readonly debitMinor: MinorUnits; readonly creditMinor: MinorUnits; readonly memo: string | null;
  }[];
}

export interface ManualJournals {
  readonly journals: readonly ManualJournalView[];
  readonly accounts: readonly JournalAccount[];
  readonly locations: readonly NamedLocation[];
  readonly rootLocationId: string | null;
}

export function fetchManualJournals(options: ApiCallOptions = {}): Promise<ApiResult<ManualJournals>> {
  return apiQuery('books.manualJournals', {}, (json) => {
    const r = asRecord(json, 'books.manualJournals');
    return {
      journals: rows(r['journals'], 'journals', (j) => ({
        id: str(j, 'id'), journalDate: str(j, 'journalDate'), reference: str(j, 'reference'), reason: str(j, 'reason'),
        posting: listedPosting(j),
        lines: rows(j['lines'], 'lines', (l) => ({
          lineNo: asCount(l['lineNo'], 'lineNo'), accountId: str(l, 'accountId'), locationId: str(l, 'locationId'),
          debitMinor: minor(l, 'debitMinor'), creditMinor: minor(l, 'creditMinor'), memo: optStr(l, 'memo'),
        })),
      })),
      accounts: mapAccounts(r['accounts']),
      locations: mapLocations(r['locations']),
      rootLocationId: optStr(r, 'rootLocationId'),
    };
  }, options);
}

export function postManualJournal(input: PostManualJournalInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.postManualJournal', postManualJournalInput, input, 'journalId', options);
}

// ── The accountant's figures ────────────────────────────────────────────────

export interface WriteDownState {
  readonly asAt: string;
  readonly locations: readonly {
    readonly locationId: string; readonly name: string; readonly stockMinor: MinorUnits;
    readonly heldMinor: MinorUnits; readonly asAt: string | null;
  }[];
}

export function fetchWriteDownState(options: ApiCallOptions = {}): Promise<ApiResult<WriteDownState>> {
  return apiQuery('books.writeDownState', {}, (json) => {
    const r = asRecord(json, 'books.writeDownState');
    return {
      asAt: str(r, 'asAt'),
      locations: rows(r['locations'], 'locations', (l) => ({
        locationId: str(l, 'locationId'), name: str(l, 'name'), stockMinor: minor(l, 'stockMinor'),
        heldMinor: minor(l, 'heldMinor'), asAt: optStr(l, 'asAt'),
      })),
    };
  }, options);
}

export function recordInventoryWriteDown(input: RecordInventoryWriteDownInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordInventoryWriteDown', recordInventoryWriteDownInput, input, 'writeDownId', options);
}

export interface IncomeTaxState {
  readonly fiscalYear: { readonly code: string; readonly startsOn: string; readonly endsOn: string } | null;
  readonly chargeToDateMinor: MinorUnits | null;
  readonly paidMinor: MinorUnits | null;
  readonly lastAsAt: string | null;
  readonly rootLocationId: string | null;
}

export function fetchIncomeTaxState(asAt: string, options: ApiCallOptions = {}): Promise<ApiResult<IncomeTaxState>> {
  return apiQuery('books.incomeTaxState', { asAt }, (json) => {
    const r = asRecord(json, 'books.incomeTaxState');
    const fy = r['fiscalYear'];
    return {
      fiscalYear: fy === null || fy === undefined ? null : (() => {
        const f = asRecord(fy, 'fiscalYear');
        return { code: str(f, 'code'), startsOn: str(f, 'startsOn'), endsOn: str(f, 'endsOn') };
      })(),
      chargeToDateMinor: asOptionalScaled(r['chargeToDateMinor'], 'chargeToDateMinor'),
      paidMinor: asOptionalScaled(r['paidMinor'], 'paidMinor'),
      lastAsAt: optStr(r, 'lastAsAt'),
      rootLocationId: optStr(r, 'rootLocationId'),
    };
  }, options);
}

export function recordIncomeTaxProvision(input: RecordIncomeTaxProvisionInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordIncomeTaxProvision', recordIncomeTaxProvisionInput, input, 'provisionId', options);
}
export function recordIncomeTaxPayment(input: RecordIncomeTaxPaymentInput, options: ApiCallOptions = {}): Promise<ApiResult<Recorded>> {
  return mutate('books.recordIncomeTaxPayment', recordIncomeTaxPaymentInput, input, 'paymentId', options);
}
