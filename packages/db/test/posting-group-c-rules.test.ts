/**
 * GROUP C RULES (0042) — supplier payments, debit notes, the asset register,
 * loans, equity, manual journals, and the accountant's write-down and
 * income-tax figures. Pure functions: document in, lines out.
 *
 * Money-touching code, so CLAUDE.md §2.7 category 1: exact figures by
 * example, and balance (per location — the rule every entry keeps) by
 * property.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { presentBalanceSheet, type AccountBalance, type PresentationInput } from '../src/posting/presentation.js';
import {
  depreciationRunEntry,
  depreciationToDate,
  equityEventEntry,
  fixedAssetAcquisitionEntry,
  fixedAssetDisposalEntry,
  imbalanceByLocation,
  incomeTaxPaymentEntry,
  incomeTaxProvisionEntry,
  inventoryWriteDownEntry,
  loanCurrentPortion,
  loanReceiptEntry,
  loanRepaymentEntry,
  manualJournalEntry,
  monthEnd,
  monthsDepreciated,
  purchaseReturnEntry,
  supplierPaymentEntry,
  UnbalancedRuleError,
  type ProposedLine,
} from '../src/posting/rules.js';

const HQ = '018f0000-0000-8000-8000-00000000a001';
const YARD = '018f0000-0000-8000-8000-00000000a002';
const SUPPLIER = '018f0000-0000-8000-8000-00000000b001';
const COST = '018f0000-0000-8000-8000-00000000e001';
const ACCUM = '018f0000-0000-8000-8000-00000000e002';
const EXPENSE = '018f0000-0000-8000-8000-00000000e003';

function side(lines: readonly ProposedLine[], role: string, s: 'dr' | 'cr', accountId?: string): bigint {
  return lines
    .filter((l) => l.role === role && (accountId === undefined || l.accountId === accountId))
    .reduce((a, l) => a + (s === 'dr' ? l.debitMinor : l.creditMinor), 0n);
}

function balancedEverywhere(lines: readonly ProposedLine[]): boolean {
  return imbalanceByLocation(lines).size === 0 && lines.every((l) => l.debitMinor >= 0n && l.creditMinor >= 0n);
}

const amount = fc.bigInt({ min: 1n, max: 10_000_000_000n });

describe('supplier payments', () => {
  it('clears the invoice where it was raised and the landed cost where the goods arrived', () => {
    const e = supplierPaymentEntry({
      paymentId: 'p1', paidOn: '2027-02-01', payingLocationId: HQ, paidFrom: 'BANK', amountMinor: 150_000n,
      allocations: [
        { kind: 'INVOICE', locationId: YARD, amountMinor: 120_000n, supplierId: SUPPLIER },
        { kind: 'LANDED_COST', locationId: YARD, amountMinor: 30_000n },
      ],
    });
    expect(side(e.lines, 'AP_TRADE', 'dr')).toBe(120_000n);
    expect(e.lines.find((l) => l.role === 'AP_TRADE')!.counterpartyId).toBe(SUPPLIER);
    expect(side(e.lines, 'ACCRUED_LANDED_COSTS', 'dr')).toBe(30_000n);
    expect(side(e.lines, 'BANK', 'cr')).toBe(150_000n);
    // The yard's debits are cleared to HQ, where the money left.
    expect(side(e.lines, 'INTERLOC_CLEARING', 'cr')).toBe(150_000n);
    expect(side(e.lines, 'INTERLOC_CLEARING', 'dr')).toBe(150_000n);
    expect(balancedEverywhere(e.lines)).toBe(true);
  });

  it('refuses money that is not wholly set against bills', () => {
    expect(() => supplierPaymentEntry({
      paymentId: 'p1', paidOn: '2027-02-01', payingLocationId: HQ, paidFrom: 'BANK', amountMinor: 100n,
      allocations: [{ kind: 'INVOICE', locationId: HQ, amountMinor: 90n, supplierId: SUPPLIER }],
    })).toThrow(UnbalancedRuleError);
  });

  it('balances at every location for any allocation', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ kind: fc.constantFrom('INVOICE' as const, 'LANDED_COST' as const), loc: fc.constantFrom(HQ, YARD), a: amount }), { minLength: 1, maxLength: 6 }),
      fc.constantFrom(HQ, YARD),
      fc.constantFrom('BANK' as const, 'MOBILE_MONEY' as const, 'CASH' as const),
      (allocs, paying, from) => {
        const total = allocs.reduce((s, x) => s + x.a, 0n);
        const e = supplierPaymentEntry({
          paymentId: 'p', paidOn: '2027-02-01', payingLocationId: paying, paidFrom: from, amountMinor: total,
          allocations: allocs.map((x) => ({ kind: x.kind, locationId: x.loc, amountMinor: x.a, supplierId: SUPPLIER })),
        });
        return balancedEverywhere(e.lines);
      },
    ));
  });
});

describe('debit notes', () => {
  it('before costing is confirmed, the stock leaves at the note\'s net and the tax claim is reversed', () => {
    const e = purchaseReturnEntry({
      returnId: 'r1', returnDate: '2027-02-03', locationId: YARD, invoiceLocationId: YARD, supplierId: SUPPLIER,
      totalMinor: 11_500n, taxes: [{ taxCode: 'VAT', taxMinor: 1_500n, inputDeductible: true }], inventoryCostMinor: null,
    });
    expect(side(e.lines, 'AP_TRADE', 'dr')).toBe(11_500n);
    expect(side(e.lines, 'INPUT_TAX', 'cr')).toBe(1_500n);
    expect(side(e.lines, 'INVENTORY', 'cr')).toBe(10_000n);
    expect(e.lines.some((l) => l.role === 'PPV')).toBe(false);
  });

  it('at weighted-average cost, the difference from the credit goes to price variance', () => {
    const e = purchaseReturnEntry({
      returnId: 'r1', returnDate: '2027-02-03', locationId: YARD, invoiceLocationId: HQ, supplierId: SUPPLIER,
      totalMinor: 10_000n, taxes: [], inventoryCostMinor: 9_400n,
    });
    expect(side(e.lines, 'INVENTORY', 'cr')).toBe(9_400n);
    expect(side(e.lines, 'PPV', 'cr')).toBe(600n); // credited more than the stock cost: a gain
    expect(balancedEverywhere(e.lines)).toBe(true);
  });

  it('non-recoverable tax leaves with the goods it was capitalised into', () => {
    const e = purchaseReturnEntry({
      returnId: 'r1', returnDate: '2027-02-03', locationId: YARD, invoiceLocationId: YARD, supplierId: SUPPLIER,
      totalMinor: 11_500n, taxes: [{ taxCode: 'VAT', taxMinor: 1_500n, inputDeductible: false }], inventoryCostMinor: null,
    });
    expect(side(e.lines, 'INPUT_TAX', 'cr')).toBe(0n);
    expect(side(e.lines, 'INVENTORY', 'cr')).toBe(11_500n);
  });

  it('balances for any note, tax and cost', () => {
    fc.assert(fc.property(amount, fc.bigInt({ min: 0n, max: 1_000_000n }), fc.option(fc.bigInt({ min: 0n, max: 10_000_000_000n })), fc.constantFrom(HQ, YARD),
      (net, tax, cost, invAt) => {
        const e = purchaseReturnEntry({
          returnId: 'r', returnDate: '2027-02-03', locationId: YARD, invoiceLocationId: invAt, supplierId: SUPPLIER,
          totalMinor: net + tax, taxes: tax === 0n ? [] : [{ taxCode: 'VAT', taxMinor: tax, inputDeductible: true }],
          inventoryCostMinor: cost,
        });
        return balancedEverywhere(e.lines) && side(e.lines, 'AP_TRADE', 'dr') === net + tax;
      }));
  });
});

describe('depreciation', () => {
  const van = { costMinor: 12_000_000n, residualMinor: 0n, usefulLifeMonths: 60, availableOn: '2027-01-15' };

  it('starts the month after the asset is ready for use', () => {
    expect(monthsDepreciated(van, '2027-01-31')).toBe(0);
    expect(monthsDepreciated(van, '2027-02-28')).toBe(1);
    expect(depreciationToDate(van, '2027-02-28')).toBe(200_000n);
    expect(depreciationToDate(van, '2027-12-31')).toBe(2_200_000n);
  });

  it('stops at the residual value, however long the register runs', () => {
    const tools = { costMinor: 100_000n, residualMinor: 10_000n, usefulLifeMonths: 7, availableOn: '2026-08-10' };
    expect(depreciationToDate(tools, '2027-03-31')).toBe(90_000n);
    expect(depreciationToDate(tools, '2035-03-31')).toBe(90_000n);
  });

  it('cumulative, so rounding never builds up: monthly charges are never negative and sum to cost less residual exactly', () => {
    fc.assert(fc.property(
      fc.bigInt({ min: 2n, max: 50_000_000_000n }), fc.bigInt({ min: 0n, max: 99n }), fc.integer({ min: 1, max: 240 }),
      (cost, residualPct, life) => {
        const residual = (cost * residualPct) / 100n;
        if (residual >= cost) return true;
        const asset = { costMinor: cost, residualMinor: residual, usefulLifeMonths: life, availableOn: '2027-01-20' };
        let prev = 0n;
        for (let m = 1; m <= life + 2; m += 1) {
          const y = 2027 + Math.floor(m / 12);
          const month = (m % 12) + 1;
          const through = monthEnd(`${String(y)}-${String(month).padStart(2, '0')}-01`);
          const now = depreciationToDate(asset, through);
          if (now < prev) return false;
          prev = now;
        }
        return prev === cost - residual;
      },
    ), { numRuns: 200 });
  });

  it('a run posts each asset\'s charge to its class\'s accounts', () => {
    const e = depreciationRunEntry({
      runId: 'd1', throughDate: '2027-02-28',
      charges: [
        { assetId: 'a1', locationId: HQ, expenseAccountId: EXPENSE, accumulatedAccountId: ACCUM, amountMinor: 200_000n },
        { assetId: 'a2', locationId: YARD, expenseAccountId: EXPENSE, accumulatedAccountId: ACCUM, amountMinor: 5_000n },
      ],
    });
    expect(side(e.lines, 'ACCOUNT', 'dr', EXPENSE)).toBe(205_000n);
    expect(side(e.lines, 'ACCOUNT', 'cr', ACCUM)).toBe(205_000n);
    expect(balancedEverywhere(e.lines)).toBe(true);
  });

  it('month ends, leap years included', () => {
    expect(monthEnd('2028-02-03')).toBe('2028-02-29');
    expect(monthEnd('2027-02-03')).toBe('2027-02-28');
    expect(monthEnd('2027-12-31')).toBe('2027-12-31');
  });
});

describe('assets bought and disposed', () => {
  it('an acquisition debits the class cost account where the asset sits', () => {
    const e = fixedAssetAcquisitionEntry({
      assetId: 'a1', acquiredOn: '2027-01-15', locationId: YARD, costAccountId: COST, costMinor: 500_000n,
      paidFrom: 'BANK', payingLocationId: HQ,
    });
    expect(side(e.lines, 'ACCOUNT', 'dr', COST)).toBe(500_000n);
    expect(side(e.lines, 'BANK', 'cr')).toBe(500_000n);
    expect(balancedEverywhere(e.lines)).toBe(true);
  });

  it('a sale above carrying amount is a gain; scrapping for nothing is a loss of the carrying amount', () => {
    const base = {
      disposalId: 'x', disposedOn: '2028-01-10', locationId: YARD, costAccountId: COST, accumulatedAccountId: ACCUM,
      costMinor: 1_000_000n, accumulatedMinor: 700_000n, receivingLocationId: HQ,
    };
    const sold = fixedAssetDisposalEntry({ ...base, proceedsMinor: 400_000n, receivedInto: 'BANK' });
    expect(side(sold.lines, 'ASSET_DISPOSAL_GAIN_LOSS', 'cr')).toBe(100_000n);
    expect(side(sold.lines, 'ACCOUNT', 'cr', COST)).toBe(1_000_000n);
    expect(side(sold.lines, 'ACCOUNT', 'dr', ACCUM)).toBe(700_000n);
    expect(side(sold.lines, 'BANK', 'dr')).toBe(400_000n);
    const scrapped = fixedAssetDisposalEntry({ ...base, proceedsMinor: 0n, receivedInto: null });
    expect(side(scrapped.lines, 'ASSET_DISPOSAL_GAIN_LOSS', 'dr')).toBe(300_000n);
  });

  it('every disposal balances and nets the asset off the register', () => {
    fc.assert(fc.property(amount, fc.bigInt({ min: 0n, max: 100n }), fc.bigInt({ min: 0n, max: 20_000_000_000n }), fc.constantFrom(HQ, YARD),
      (cost, pct, proceeds, at) => {
        const acc = (cost * pct) / 100n;
        const e = fixedAssetDisposalEntry({
          disposalId: 'x', disposedOn: '2028-01-10', locationId: YARD, costAccountId: COST, accumulatedAccountId: ACCUM,
          costMinor: cost, accumulatedMinor: acc, proceedsMinor: proceeds,
          receivedInto: proceeds === 0n ? null : 'CASH', receivingLocationId: at,
        });
        const net = side(e.lines, 'ACCOUNT', 'cr', COST) - side(e.lines, 'ACCOUNT', 'dr', ACCUM);
        return balancedEverywhere(e.lines) && net === cost - acc;
      }));
  });
});

describe('loans', () => {
  it('a receipt and a repayment split by the lender\'s statement', () => {
    const r = loanReceiptEntry({ loanId: 'l1', receivedOn: '2027-01-02', locationId: HQ, receivedInto: 'BANK', principalMinor: 5_000_000n });
    expect(side(r.lines, 'LOAN_PAYABLE', 'cr')).toBe(5_000_000n);
    const p = loanRepaymentEntry({
      repaymentId: 'r1', loanId: 'l1', paidOn: '2027-02-02', locationId: HQ, paidFrom: 'BANK',
      principalMinor: 400_000n, interestMinor: 75_000n,
    });
    expect(side(p.lines, 'LOAN_PAYABLE', 'dr')).toBe(400_000n);
    expect(side(p.lines, 'INTEREST_EXPENSE', 'dr')).toBe(75_000n);
    expect(side(p.lines, 'BANK', 'cr')).toBe(475_000n);
  });

  it('the current portion is the schedule\'s next twelve months, less what was paid early, within what is owed', () => {
    const schedule = Array.from({ length: 24 }, (_, i) => ({
      dueOn: monthEnd(`${String(2027 + Math.floor((i + 1) / 12))}-${String(((i + 1) % 12) + 1).padStart(2, '0')}-01`),
      principalMinor: 100_000n,
    }));
    // As at 2027-01-31: instalments due Feb 2027 … Jan 2028 (12) plus Jan 2027 itself.
    const due = schedule.filter((s) => s.dueOn <= '2028-01-31').length;
    expect(loanCurrentPortion(schedule, 0n, 2_400_000n, '2027-01-31')).toBe(BigInt(due) * 100_000n);
    expect(loanCurrentPortion(schedule, 300_000n, 2_100_000n, '2027-01-31')).toBe(BigInt(due) * 100_000n - 300_000n);
    expect(loanCurrentPortion(schedule, 0n, 50_000n, '2027-01-31')).toBe(50_000n);
    expect(loanCurrentPortion([], 0n, 1_000n, '2027-01-31')).toBe(0n);
  });

  it('the current portion is never negative and never more than is owed', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ m: fc.integer({ min: 0, max: 60 }), p: amount }), { maxLength: 30 }),
      fc.bigInt({ min: 0n, max: 100_000_000_000n }), fc.bigInt({ min: -1_000n, max: 100_000_000_000n }),
      (rows, repaid, outstanding) => {
        const schedule = rows.map((r) => ({
          dueOn: monthEnd(`${String(2027 + Math.floor(r.m / 12))}-${String((r.m % 12) + 1).padStart(2, '0')}-01`),
          principalMinor: r.p,
        }));
        const c = loanCurrentPortion(schedule, repaid, outstanding, '2027-06-30');
        return c >= 0n && c <= (outstanding > 0n ? outstanding : 0n);
      }));
  });
});

describe('equity', () => {
  it('capital in, a dividend declared and then paid', () => {
    const cap = equityEventEntry({ eventId: 'e1', kind: 'CAPITAL_INTRODUCED', occurredOn: '2027-01-01', locationId: HQ, amountMinor: 9_000n, paidFrom: 'BANK' });
    expect(side(cap.lines, 'STATED_CAPITAL', 'cr')).toBe(9_000n);
    const dec = equityEventEntry({ eventId: 'e2', kind: 'DIVIDEND_DECLARED', occurredOn: '2027-07-01', locationId: HQ, amountMinor: 2_000n, paidFrom: null });
    expect(side(dec.lines, 'RETAINED_EARNINGS', 'dr')).toBe(2_000n);
    expect(side(dec.lines, 'DIVIDENDS_PAYABLE', 'cr')).toBe(2_000n);
    const paid = equityEventEntry({ eventId: 'e3', kind: 'DIVIDEND_PAID', occurredOn: '2027-07-20', locationId: HQ, amountMinor: 2_000n, paidFrom: 'MOBILE_MONEY' });
    expect(side(paid.lines, 'DIVIDENDS_PAYABLE', 'dr')).toBe(2_000n);
    expect(side(paid.lines, 'MOMO_WALLET', 'cr')).toBe(2_000n);
  });

  it('a declaration moves no money, and a payment must say where from', () => {
    expect(() => equityEventEntry({ eventId: 'e', kind: 'DIVIDEND_DECLARED', occurredOn: '2027-07-01', locationId: HQ, amountMinor: 1n, paidFrom: 'BANK' })).toThrow(UnbalancedRuleError);
    expect(() => equityEventEntry({ eventId: 'e', kind: 'DIVIDEND_PAID', occurredOn: '2027-07-01', locationId: HQ, amountMinor: 1n, paidFrom: null })).toThrow(UnbalancedRuleError);
  });
});

describe('manual journals', () => {
  it('posts the lines as written, against the named accounts', () => {
    const e = manualJournalEntry({
      journalId: 'j1', journalDate: '2027-03-31',
      lines: [
        { accountId: EXPENSE, locationId: HQ, debitMinor: 1_000n, creditMinor: 0n, memo: 'accrued audit fee' },
        { accountId: ACCUM, locationId: HQ, debitMinor: 0n, creditMinor: 1_000n },
      ],
    });
    expect(e.lines).toHaveLength(2);
    expect(e.lines[0]!.memo).toBe('accrued audit fee');
  });

  it('refuses a journal that balances overall but not at each location', () => {
    expect(() => manualJournalEntry({
      journalId: 'j1', journalDate: '2027-03-31',
      lines: [
        { accountId: EXPENSE, locationId: HQ, debitMinor: 1_000n, creditMinor: 0n },
        { accountId: ACCUM, locationId: YARD, debitMinor: 0n, creditMinor: 1_000n },
      ],
    })).toThrow(UnbalancedRuleError);
    expect(imbalanceByLocation([
      { locationId: HQ, debitMinor: 1_000n, creditMinor: 0n },
      { locationId: YARD, debitMinor: 0n, creditMinor: 1_000n },
    ])).toEqual(new Map([[HQ, 1_000n], [YARD, -1_000n]]));
  });

  it('refuses a line with both sides or neither', () => {
    expect(() => manualJournalEntry({
      journalId: 'j1', journalDate: '2027-03-31',
      lines: [{ accountId: EXPENSE, locationId: HQ, debitMinor: 5n, creditMinor: 5n }],
    })).toThrow(UnbalancedRuleError);
  });
});

describe("the accountant's figures", () => {
  it('a write-down posts the change, and a reversal when it falls', () => {
    const up = inventoryWriteDownEntry({ writeDownId: 'w1', asAt: '2027-07-31', locationId: YARD, deltaMinor: 40_000n });
    expect(side(up.lines, 'INVENTORY_WRITE_DOWN_EXPENSE', 'dr')).toBe(40_000n);
    expect(side(up.lines, 'INVENTORY_WRITE_DOWN', 'cr')).toBe(40_000n);
    const down = inventoryWriteDownEntry({ writeDownId: 'w2', asAt: '2027-08-31', locationId: YARD, deltaMinor: -15_000n });
    expect(side(down.lines, 'INVENTORY_WRITE_DOWN_EXPENSE', 'cr')).toBe(15_000n);
    expect(side(down.lines, 'INVENTORY_WRITE_DOWN', 'dr')).toBe(15_000n);
  });

  it('income tax posts the change in the charge, and payments clear it', () => {
    const p = incomeTaxProvisionEntry({ provisionId: 't1', asAt: '2027-01-31', locationId: HQ, deltaMinor: 250_000n });
    expect(side(p.lines, 'TAX_EXPENSE', 'dr')).toBe(250_000n);
    expect(side(p.lines, 'TAX_PAYABLE', 'cr')).toBe(250_000n);
    const pay = incomeTaxPaymentEntry({ paymentId: 'tp', paidOn: '2027-02-10', locationId: HQ, paidFrom: 'BANK', amountMinor: 100_000n });
    expect(side(pay.lines, 'TAX_PAYABLE', 'dr')).toBe(100_000n);
  });

  it('zero change posts nothing', () => {
    expect(() => inventoryWriteDownEntry({ writeDownId: 'w', asAt: '2027-07-31', locationId: YARD, deltaMinor: 0n })).toThrow(UnbalancedRuleError);
    expect(() => incomeTaxProvisionEntry({ provisionId: 't', asAt: '2027-07-31', locationId: HQ, deltaMinor: 0n })).toThrow(UnbalancedRuleError);
  });

  it('any change balances', () => {
    fc.assert(fc.property(fc.bigInt({ min: -10_000_000_000n, max: 10_000_000_000n }).filter((d) => d !== 0n), (d) =>
      balancedEverywhere(inventoryWriteDownEntry({ writeDownId: 'w', asAt: '2027-07-31', locationId: YARD, deltaMinor: d }).lines)
      && balancedEverywhere(incomeTaxProvisionEntry({ provisionId: 't', asAt: '2027-07-31', locationId: HQ, deltaMinor: d }).lines)));
  });
});

describe('borrowings due within a year are current', () => {
  const loan: AccountBalance = { accountId: 'loan', code: '2500', name: 'Loan payable', accountType: 'LIABILITY', controlKind: null, netDebitMinor: -1_000_000n };
  const bank: AccountBalance = { accountId: 'bank', code: '1200', name: 'Bank', accountType: 'ASSET', controlKind: 'BANK', netDebitMinor: 1_000_000n };
  const base: PresentationInput = {
    accounts: [bank, loan], receivablesByCounterparty: [], taxAccountIds: new Set(), retainedEarningsAccountIds: new Set(),
    priorYearsResultMinor: 0n, profitForYearMinor: 0n, loanAccountIds: new Set(['loan']),
  };

  it('moves the current portion out of the loan line, and the sheet still balances', () => {
    const bs = presentBalanceSheet({ ...base, loanCurrentPortionMinor: 300_000n });
    expect(bs.lines.find((l) => l.key === 'account:loan')!.amountMinor).toBe(700_000n);
    expect(bs.lines.find((l) => l.kind === 'loan_current_portion')!.amountMinor).toBe(300_000n);
    expect(bs.reclassifications.map((r) => r.kind)).toContain('loan_current_portion');
    expect(bs.liabilityMinor).toBe(1_000_000n);
    expect(bs.balanced).toBe(true);
  });

  it('never moves more than the loan accounts owe', () => {
    const bs = presentBalanceSheet({ ...base, loanCurrentPortionMinor: 5_000_000n });
    expect(bs.lines.find((l) => l.key === 'account:loan')!.amountMinor).toBe(0n);
    expect(bs.lines.find((l) => l.kind === 'loan_current_portion')!.amountMinor).toBe(1_000_000n);
    expect(bs.liabilityMinor).toBe(1_000_000n);
  });

  it('for any portion, liabilities and the difference are unchanged', () => {
    fc.assert(fc.property(fc.bigInt({ min: 0n, max: 10_000_000n }), fc.bigInt({ min: -2_000_000n, max: 2_000_000n }), (portion, owing) => {
      const accounts = [bank, { ...loan, netDebitMinor: owing }];
      const without = presentBalanceSheet({ ...base, accounts });
      const withIt = presentBalanceSheet({ ...base, accounts, loanCurrentPortionMinor: portion });
      return withIt.liabilityMinor === without.liabilityMinor && withIt.differenceMinor === without.differenceMinor;
    }));
  });
});
