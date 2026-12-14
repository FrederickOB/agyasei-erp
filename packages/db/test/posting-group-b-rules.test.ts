/**
 * GROUP B RULES (0041) — payroll and tax settlements, the credit-loss
 * allowance, supplier invoices, landed costs and the opening position.
 *
 * Money-touching code, CLAUDE.md §2.7 category 1: exact figures by example,
 * and balance per location — with inter-location clearing netting to zero —
 * by property, because these are the rules that move money BETWEEN
 * locations and an imbalance there is the kind nothing else detects.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  allocateLandedCost,
  assertBalances,
  clearingNets,
  creditLossAllowanceEntry,
  landedCostEntry,
  openingBalanceEntry,
  openingPosition,
  payrollPaymentEntry,
  requiredAllowance,
  supplierInvoiceEntry,
  taxSettlementEntry,
  UnbalancedRuleError,
  type OpeningBalanceDocument,
  type ProposedLine,
} from '../src/posting/rules.js';
import { bandLabels, bandOf } from '../src/posting/books.js';

const ROOT = '018f0000-0000-8000-8000-00000000a000';
const TECHIMAN = '018f0000-0000-8000-8000-00000000a001';
const SUNYANI = '018f0000-0000-8000-8000-00000000a002';
const SUPPLIER = '018f0000-0000-8000-8000-00000000b001';
const EMP1 = '018f0000-0000-8000-8000-00000000e001';
const EMP2 = '018f0000-0000-8000-8000-00000000e002';
const CEMENT = '018f0000-0000-8000-8000-00000000c001';
const STEEL = '018f0000-0000-8000-8000-00000000c002';
const ACC_BANK = '018f0000-0000-8000-8000-00000000f001';
const ACC_VAN = '018f0000-0000-8000-8000-00000000f002';
const ACC_LOAN = '018f0000-0000-8000-8000-00000000f003';

function total(lines: readonly ProposedLine[], role: string, side: 'dr' | 'cr', loc?: string): bigint {
  return lines
    .filter((l) => l.role === role && (loc === undefined || l.locationId === loc))
    .reduce((a, l) => a + (side === 'dr' ? l.debitMinor : l.creditMinor), 0n);
}

const locArb = fc.constantFrom(ROOT, TECHIMAN, SUNYANI);
const amountArb = fc.bigInt({ min: 1n, max: 10_000_000_000n });

// ---------------------------------------------------------------------------

describe('payroll payment — clears what the bureau said was owed, where it was raised', () => {
  it('net pay paid from the bank at HQ clears each outlet through clearing', () => {
    const e = payrollPaymentEntry({
      paymentId: 'p1', paidOn: '2027-02-01', payingLocationId: ROOT, paidFrom: 'BANK', liability: 'NET_PAY',
      owed: [
        { locationId: TECHIMAN, role: 'NET_PAY_PAYABLE', amountMinor: 150_000n, employeeId: EMP1 },
        { locationId: SUNYANI, role: 'NET_PAY_PAYABLE', amountMinor: 120_000n, employeeId: EMP2 },
      ],
    });
    expect(e.sourceKind).toBe('payroll_payment');
    expect(total(e.lines, 'NET_PAY_PAYABLE', 'dr', TECHIMAN)).toBe(150_000n);
    expect(total(e.lines, 'NET_PAY_PAYABLE', 'dr', SUNYANI)).toBe(120_000n);
    expect(total(e.lines, 'BANK', 'cr', ROOT)).toBe(270_000n);
    expect(total(e.lines, 'INTERLOC_CLEARING', 'cr', TECHIMAN)).toBe(150_000n);
    expect(total(e.lines, 'INTERLOC_CLEARING', 'dr', ROOT)).toBe(270_000n);
    expect(clearingNets(e.lines)).toBe(true);
    // Net pay is owed to a person, and the line says which.
    expect(e.lines.find((l) => l.role === 'NET_PAY_PAYABLE' && l.locationId === TECHIMAN)?.counterpartyId).toBe(EMP1);
  });

  it('paid where it was raised needs no clearing at all', () => {
    const e = payrollPaymentEntry({
      paymentId: 'p2', paidOn: '2027-02-01', payingLocationId: TECHIMAN, paidFrom: 'MOBILE_MONEY', liability: 'EMPLOYEE_TAX',
      owed: [{ locationId: TECHIMAN, role: 'EMPLOYEE_TAX_PAYABLE', amountMinor: 30_000n }],
    });
    expect(e.lines).toEqual([
      { role: 'EMPLOYEE_TAX_PAYABLE', locationId: TECHIMAN, debitMinor: 30_000n, creditMinor: 0n },
      { role: 'MOMO_WALLET', locationId: TECHIMAN, debitMinor: 0n, creditMinor: 30_000n },
    ]);
  });

  it('social security clears the employee AND employer payables in one remittance', () => {
    const e = payrollPaymentEntry({
      paymentId: 'p3', paidOn: '2027-02-14', payingLocationId: TECHIMAN, paidFrom: 'BANK', liability: 'SOCIAL_SECURITY',
      owed: [
        { locationId: TECHIMAN, role: 'EMPLOYEE_SOCIAL_PAYABLE', amountMinor: 5_500n },
        { locationId: TECHIMAN, role: 'EMPLOYER_SOCIAL_PAYABLE', amountMinor: 13_000n },
      ],
    });
    expect(total(e.lines, 'BANK', 'cr')).toBe(18_500n);
  });

  it('refuses a payable that is not this liability, and a period that owes nothing', () => {
    expect(() => payrollPaymentEntry({
      paymentId: 'p4', paidOn: '2027-02-01', payingLocationId: ROOT, paidFrom: 'BANK', liability: 'NET_PAY',
      owed: [{ locationId: ROOT, role: 'EMPLOYEE_TAX_PAYABLE', amountMinor: 1n }],
    })).toThrow(UnbalancedRuleError);
    expect(() => payrollPaymentEntry({
      paymentId: 'p5', paidOn: '2027-02-01', payingLocationId: ROOT, paidFrom: 'BANK', liability: 'NET_PAY', owed: [],
    })).toThrow(/owes nothing/);
  });

  it('property: balances per location and clearing nets, wherever it is paid from', () => {
    fc.assert(fc.property(
      locArb,
      fc.array(fc.record({ loc: locArb, amount: amountArb }), { minLength: 1, maxLength: 8 }),
      (paying, owed) => {
        const e = payrollPaymentEntry({
          paymentId: 'p', paidOn: '2027-02-01', payingLocationId: paying, paidFrom: 'BANK', liability: 'NET_PAY',
          owed: owed.map((o) => ({ locationId: o.loc, role: 'NET_PAY_PAYABLE' as const, amountMinor: o.amount })),
        });
        assertBalances('p', e.lines);
        expect(clearingNets(e.lines)).toBe(true);
        expect(total(e.lines, 'BANK', 'cr')).toBe(owed.reduce((a, o) => a + o.amount, 0n));
      },
    ));
  });
});

// ---------------------------------------------------------------------------

describe('tax settlement — clears output and input tax; a filed difference is booked openly', () => {
  it('pays the proposed net exactly: no difference line', () => {
    const e = taxSettlementEntry({
      settlementId: 't1', paidOn: '2027-02-15', payingLocationId: ROOT, paidFrom: 'BANK', paidMinor: 70_000n,
      parts: [
        { locationId: TECHIMAN, outputMinor: 100_000n, inputMinor: 40_000n },
        { locationId: SUNYANI, outputMinor: 15_000n, inputMinor: 5_000n },
      ],
    });
    expect(total(e.lines, 'OUTPUT_TAX', 'dr', TECHIMAN)).toBe(100_000n);
    expect(total(e.lines, 'INPUT_TAX', 'cr', TECHIMAN)).toBe(40_000n);
    expect(total(e.lines, 'OUTPUT_TAX', 'dr', SUNYANI)).toBe(15_000n);
    expect(total(e.lines, 'BANK', 'cr', ROOT)).toBe(70_000n);
    expect(e.lines.some((l) => l.role === 'TAX_SETTLEMENT_DIFFERENCE')).toBe(false);
    expect(clearingNets(e.lines)).toBe(true);
  });

  it('paid more than proposed: the excess is a debit on the difference account; less: a credit', () => {
    const parts = [{ locationId: ROOT, outputMinor: 50_000n, inputMinor: 10_000n }];
    const more = taxSettlementEntry({ settlementId: 't2', paidOn: '2027-02-15', payingLocationId: ROOT, paidFrom: 'BANK', paidMinor: 40_250n, parts });
    expect(total(more.lines, 'TAX_SETTLEMENT_DIFFERENCE', 'dr')).toBe(250n);
    const less = taxSettlementEntry({ settlementId: 't3', paidOn: '2027-02-15', payingLocationId: ROOT, paidFrom: 'BANK', paidMinor: 39_900n, parts });
    expect(total(less.lines, 'TAX_SETTLEMENT_DIFFERENCE', 'cr')).toBe(100n);
  });

  it('a location with more input than output still clears on both sides', () => {
    const e = taxSettlementEntry({
      settlementId: 't4', paidOn: '2027-02-15', payingLocationId: ROOT, paidFrom: 'BANK', paidMinor: 5_000n,
      parts: [
        { locationId: ROOT, outputMinor: 20_000n, inputMinor: 0n },
        { locationId: SUNYANI, outputMinor: 1_000n, inputMinor: 16_000n },
      ],
    });
    assertBalances('t', e.lines);
    expect(total(e.lines, 'INPUT_TAX', 'cr', SUNYANI)).toBe(16_000n);
  });

  it('refuses when input covers output — nothing to pay, carry it forward', () => {
    expect(() => taxSettlementEntry({
      settlementId: 't5', paidOn: '2027-02-15', payingLocationId: ROOT, paidFrom: 'BANK', paidMinor: 0n,
      parts: [{ locationId: ROOT, outputMinor: 10n, inputMinor: 10n }],
    })).toThrow(/carry it forward/);
  });

  it('property: balances per location for any split and any filed amount', () => {
    fc.assert(fc.property(
      locArb,
      fc.array(fc.record({ loc: locArb, out: amountArb, inp: fc.bigInt({ min: 0n, max: 1_000_000n }) }), { minLength: 1, maxLength: 6 }),
      fc.bigInt({ min: 0n, max: 20_000_000_000n }),
      (paying, parts, paid) => {
        const net = parts.reduce((a, p) => a + p.out - p.inp, 0n);
        fc.pre(net > 0n);
        const e = taxSettlementEntry({
          settlementId: 't', paidOn: '2027-02-15', payingLocationId: paying, paidFrom: 'BANK', paidMinor: paid,
          parts: parts.map((p) => ({ locationId: p.loc, outputMinor: p.out, inputMinor: p.inp })),
        });
        assertBalances('t', e.lines);
        expect(clearingNets(e.lines)).toBe(true);
        const diff = total(e.lines, 'TAX_SETTLEMENT_DIFFERENCE', 'dr') - total(e.lines, 'TAX_SETTLEMENT_DIFFERENCE', 'cr');
        expect(diff).toBe(paid - net);
      },
    ));
  });
});

// ---------------------------------------------------------------------------

describe('credit-loss allowance — the rates meet the ageing, and only the movement posts', () => {
  it('bands match the credit screen: current, each band, the tail', () => {
    expect(bandLabels([30, 60, 90])).toEqual(['current', '1-30', '31-60', '61-90', '90+']);
    expect([0, -3, 1, 30, 31, 90, 91, 400].map((d) => bandOf(d, [30, 60, 90]))).toEqual([0, 0, 1, 1, 2, 3, 4, 4]);
  });

  it('required = Σ band × rate, each band rounded once half-up', () => {
    // 1% of 12,345 = 123.45 → 123; 5% of 10,001 = 500.05 → 500; 50% of 3 = 1.5 → 2
    expect(requiredAllowance([12_345n, 10_001n, 3n, 0n, 0n], [100, 500, 5000, 7500, 10000])).toBe(625n);
    expect(requiredAllowance([0n, 0n, 0n, 0n, 999n], [0, 0, 0, 0, 10000])).toBe(999n);
    expect(() => requiredAllowance([1n], [1, 2])).toThrow(RangeError);
  });

  it('an increase is Dr BAD_DEBT_EXPENSE / Cr CREDIT_LOSS_ALLOWANCE; a release the reverse', () => {
    const up = creditLossAllowanceEntry({ runId: 'c1', asAt: '2027-01-31', locationId: ROOT, deltaMinor: 4_000n });
    expect(up.lines).toEqual([
      { role: 'BAD_DEBT_EXPENSE', locationId: ROOT, debitMinor: 4_000n, creditMinor: 0n },
      { role: 'CREDIT_LOSS_ALLOWANCE', locationId: ROOT, debitMinor: 0n, creditMinor: 4_000n },
    ]);
    const down = creditLossAllowanceEntry({ runId: 'c2', asAt: '2027-02-28', locationId: ROOT, deltaMinor: -1_500n });
    expect(total(down.lines, 'CREDIT_LOSS_ALLOWANCE', 'dr')).toBe(1_500n);
    expect(total(down.lines, 'BAD_DEBT_EXPENSE', 'cr')).toBe(1_500n);
    expect(() => creditLossAllowanceEntry({ runId: 'c3', asAt: '2027-02-28', locationId: ROOT, deltaMinor: 0n }))
      .toThrow(/already stands/);
  });

  it('property: the allowance never exceeds what is outstanding, and is monotone in the rates', () => {
    fc.assert(fc.property(
      fc.array(fc.bigInt({ min: 0n, max: 1_000_000_000n }), { minLength: 5, maxLength: 5 }),
      fc.array(fc.integer({ min: 0, max: 10000 }), { minLength: 5, maxLength: 5 }),
      (bands, rates) => {
        const req = requiredAllowance(bands, rates);
        expect(req).toBeGreaterThanOrEqual(0n);
        expect(req).toBeLessThanOrEqual(bands.reduce((a, b) => a + b, 0n));
        expect(requiredAllowance(bands, rates.map(() => 10000))).toBe(bands.reduce((a, b) => a + b, 0n));
      },
    ));
  });
});

// ---------------------------------------------------------------------------

describe('supplier invoice — GRNI clears into trade payables', () => {
  const base = {
    invoiceId: 'i1', invoiceDate: '2027-01-20', locationId: TECHIMAN, supplierId: SUPPLIER,
  };

  it('capture ON and the invoice matches: GRNI to AP, nothing else', () => {
    const e = supplierInvoiceEntry({
      ...base, totalMinor: 115_000n,
      receipts: [{ receiptId: 'r1', locationId: TECHIMAN, grniMinor: 115_000n, deductibleTaxMinor: 15_000n }],
      taxes: [{ taxCode: 'VAT', taxMinor: 15_000n, inputDeductible: true }],
    });
    expect(e.lines).toEqual([
      { role: 'GRNI', locationId: TECHIMAN, debitMinor: 115_000n, creditMinor: 0n, counterpartyKind: 'supplier', counterpartyId: SUPPLIER, memo: 'receipt r1' },
      { role: 'AP_TRADE', locationId: TECHIMAN, debitMinor: 0n, creditMinor: 115_000n, counterpartyKind: 'supplier', counterpartyId: SUPPLIER },
    ]);
  });

  it('capture OFF: the receipt held only the net, and the invoice claims the input tax', () => {
    const e = supplierInvoiceEntry({
      ...base, totalMinor: 115_000n,
      receipts: [{ receiptId: 'r1', locationId: TECHIMAN, grniMinor: 100_000n, deductibleTaxMinor: 0n }],
      taxes: [{ taxCode: 'VAT', taxMinor: 15_000n, inputDeductible: true }],
    });
    expect(total(e.lines, 'INPUT_TAX', 'dr')).toBe(15_000n);
    expect(total(e.lines, 'AP_TRADE', 'cr')).toBe(115_000n);
    expect(e.lines.some((l) => l.role === 'PPV')).toBe(false);
  });

  it('priced differently from the receipt: the residual is price variance', () => {
    const e = supplierInvoiceEntry({
      ...base, totalMinor: 101_200n,
      receipts: [{ receiptId: 'r1', locationId: TECHIMAN, grniMinor: 100_000n, deductibleTaxMinor: 0n }],
      taxes: [],
    });
    expect(total(e.lines, 'PPV', 'dr')).toBe(1_200n);
  });

  it('receipts at two outlets, invoice booked at one: each GRNI clears where it was received', () => {
    const e = supplierInvoiceEntry({
      ...base, totalMinor: 300_000n,
      receipts: [
        { receiptId: 'r1', locationId: TECHIMAN, grniMinor: 100_000n, deductibleTaxMinor: 0n },
        { receiptId: 'r2', locationId: SUNYANI, grniMinor: 200_000n, deductibleTaxMinor: 0n },
      ],
      taxes: [],
    });
    expect(total(e.lines, 'GRNI', 'dr', SUNYANI)).toBe(200_000n);
    expect(total(e.lines, 'INTERLOC_CLEARING', 'cr', SUNYANI)).toBe(200_000n);
    expect(total(e.lines, 'INTERLOC_CLEARING', 'dr', TECHIMAN)).toBe(200_000n);
    expect(clearingNets(e.lines)).toBe(true);
  });

  it('refuses an invoice with no receipt behind it', () => {
    expect(() => supplierInvoiceEntry({ ...base, totalMinor: 1n, receipts: [], taxes: [] })).toThrow(/no goods receipt/);
  });

  it('property: AP is the invoice total and every location balances', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ loc: locArb, grni: amountArb, ded: fc.bigInt({ min: 0n, max: 100_000n }) }), { minLength: 1, maxLength: 5 }),
      amountArb,
      fc.bigInt({ min: 0n, max: 1_000_000n }),
      (rs, totalMinor, invoiceTax) => {
        const e = supplierInvoiceEntry({
          ...base, totalMinor,
          receipts: rs.map((r, i) => ({ receiptId: `r${i}`, locationId: r.loc, grniMinor: r.grni, deductibleTaxMinor: r.ded })),
          taxes: invoiceTax > 0n ? [{ taxCode: 'VAT', taxMinor: invoiceTax, inputDeductible: true }] : [],
        });
        assertBalances('i', e.lines);
        expect(clearingNets(e.lines)).toBe(true);
        expect(total(e.lines, 'AP_TRADE', 'cr')).toBe(totalMinor);
        expect(total(e.lines, 'GRNI', 'dr')).toBe(rs.reduce((a, r) => a + r.grni, 0n));
      },
    ));
  });
});

// ---------------------------------------------------------------------------

describe('landed costs — split by value, capitalised into stock', () => {
  const targets = [
    { lineId: 'l1', productCategoryId: CEMENT, stocked: true, netMinor: 300_000n },
    { lineId: 'l2', productCategoryId: STEEL, stocked: true, netMinor: 100_000n },
    { lineId: 'l3', productCategoryId: CEMENT, stocked: false, netMinor: 0n },
  ];

  it('freight of 10,001 over 300,000 and 100,000 of goods: 7,501 and 2,500 — no pesewa lost', () => {
    expect(allocateLandedCost(10_001n, targets)).toEqual([7_501n, 2_500n, 0n]);
  });

  it('posts Dr INVENTORY per category / Cr ACCRUED_LANDED_COSTS', () => {
    const parts = allocateLandedCost(10_001n, targets).map((amountMinor, i) => ({ target: targets[i]!, amountMinor }));
    const e = landedCostEntry({ landedCostId: 'lc1', incurredOn: '2027-01-21', locationId: TECHIMAN, kind: 'FREIGHT', parts });
    expect(total(e.lines, 'INVENTORY', 'dr')).toBe(10_001n);
    expect(e.lines.filter((l) => l.role === 'INVENTORY').map((l) => l.productCategoryId).sort()).toEqual([CEMENT, STEEL].sort());
    expect(total(e.lines, 'ACCRUED_LANDED_COSTS', 'cr')).toBe(10_001n);
  });

  it('lines with no value at all take it on the first line', () => {
    expect(allocateLandedCost(100n, [{ lineId: 'a', stocked: true, netMinor: 0n }, { lineId: 'b', stocked: true, netMinor: 0n }]))
      .toEqual([100n, 0n]);
    expect(() => allocateLandedCost(0n, targets)).toThrow(RangeError);
  });

  it('property: the split always sums to the cost, and so the entry balances', () => {
    fc.assert(fc.property(
      amountArb,
      fc.array(fc.record({ net: fc.bigInt({ min: 0n, max: 5_000_000n }), stocked: fc.boolean(), cat: fc.constantFrom(CEMENT, STEEL) }), { minLength: 1, maxLength: 10 }),
      (amount, ls) => {
        const ts = ls.map((l, i) => ({ lineId: `l${i}`, productCategoryId: l.cat, stocked: l.stocked, netMinor: l.net }));
        const split = allocateLandedCost(amount, ts);
        expect(split.reduce((a, x) => a + x, 0n)).toBe(amount);
        const e = landedCostEntry({
          landedCostId: 'lc', incurredOn: '2027-01-21', locationId: TECHIMAN, kind: 'DUTY',
          parts: split.map((amountMinor, i) => ({ target: ts[i]!, amountMinor })),
        });
        assertBalances('lc', e.lines);
      },
    ));
  });
});

// ---------------------------------------------------------------------------

describe('opening position — retained earnings must agree, and are never forced', () => {
  const doc: Omit<OpeningBalanceDocument, 'retainedEarningsMinor'> = {
    openingId: 'o1', asAt: '2026-12-31', rootLocationId: ROOT,
    stock: [
      { locationId: TECHIMAN, productCategoryId: CEMENT, valueMinor: 5_000_000n },
      { locationId: TECHIMAN, productCategoryId: STEEL, valueMinor: 2_000_000n },
    ],
    cash: [{ locationId: ROOT, accountId: ACC_BANK, balanceMinor: 10_000_000n }],
    typed: [
      { locationId: ROOT, accountId: ACC_VAN, debitMinor: 8_000_000n, creditMinor: 0n, memo: 'delivery van' },
      { locationId: ROOT, accountId: ACC_LOAN, debitMinor: 0n, creditMinor: 6_000_000n, memo: 'bank loan' },
    ],
    statedCapitalMinor: 15_000_000n,
  };

  it('works out the retained earnings that would balance — and shows, never fills', () => {
    expect(openingPosition(doc)).toEqual({ netAssetsMinor: 19_000_000n, impliedRetainedEarningsMinor: 4_000_000n });
  });

  it('posts stock, cash, typed lines, capital and retained earnings, clearing the outlet to HQ', () => {
    const e = openingBalanceEntry({ ...doc, retainedEarningsMinor: 4_000_000n });
    expect(e.sourceKind).toBe('opening_balance');
    expect(total(e.lines, 'INVENTORY', 'dr', TECHIMAN)).toBe(7_000_000n);
    expect(total(e.lines, 'STATED_CAPITAL', 'cr', ROOT)).toBe(15_000_000n);
    expect(total(e.lines, 'RETAINED_EARNINGS', 'cr', ROOT)).toBe(4_000_000n);
    expect(e.lines.filter((l) => l.role === 'ACCOUNT').map((l) => l.accountId)).toEqual([ACC_BANK, ACC_VAN, ACC_LOAN]);
    expect(total(e.lines, 'INTERLOC_CLEARING', 'cr', TECHIMAN)).toBe(7_000_000n);
    expect(clearingNets(e.lines)).toBe(true);
  });

  it('a stated figure that does not agree is REFUSED with the difference, not plugged', () => {
    expect(() => openingBalanceEntry({ ...doc, retainedEarningsMinor: 3_999_000n }))
      .toThrow(/difference of 1000/);
  });

  it('accumulated losses are a debit on retained earnings', () => {
    const e = openingBalanceEntry({ ...doc, statedCapitalMinor: 20_000_000n, retainedEarningsMinor: -1_000_000n });
    expect(total(e.lines, 'RETAINED_EARNINGS', 'dr')).toBe(1_000_000n);
  });

  it('an overdrawn bank opens as a credit on its account', () => {
    const e = openingBalanceEntry({
      ...doc, cash: [{ locationId: ROOT, accountId: ACC_BANK, balanceMinor: -500_000n }],
      retainedEarningsMinor: 19_000_000n - 10_500_000n - 15_000_000n,
    });
    expect(e.lines.find((l) => l.accountId === ACC_BANK)?.creditMinor).toBe(500_000n);
  });

  it('property: whenever the stated figure agrees, it balances everywhere', () => {
    fc.assert(fc.property(
      fc.array(fc.record({ loc: locArb, v: fc.bigInt({ min: 0n, max: 1_000_000_000n }) }), { maxLength: 5 }),
      fc.array(fc.record({ loc: locArb, b: fc.bigInt({ min: -1_000_000n, max: 1_000_000_000n }) }), { maxLength: 3 }),
      fc.bigInt({ min: 0n, max: 2_000_000_000n }),
      (stock, cash, capital) => {
        const d = {
          ...doc, typed: [],
          stock: stock.map((s) => ({ locationId: s.loc, productCategoryId: CEMENT, valueMinor: s.v })),
          cash: cash.map((c) => ({ locationId: c.loc, accountId: ACC_BANK, balanceMinor: c.b })),
          statedCapitalMinor: capital,
        };
        const re = openingPosition(d).impliedRetainedEarningsMinor;
        fc.pre(capital > 0n || re !== 0n || stock.some((s) => s.v > 0n) || cash.some((c) => c.b !== 0n));
        const e = openingBalanceEntry({ ...d, retainedEarningsMinor: re });
        assertBalances('o', e.lines);
        expect(clearingNets(e.lines)).toBe(true);
      },
    ));
  });
});
