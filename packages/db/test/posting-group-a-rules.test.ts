/**
 * GROUP A RULES (0040) — goods receipts with the supplier's tax, expenses and
 * their voids, and write-offs. Pure functions: document in, lines out.
 *
 * Money-touching code, so CLAUDE.md §2.7 category 1: every rule is checked
 * for exact figures by example AND for balance by property, because a rule
 * that balances on the three examples somebody thought of is the rule that
 * fails on the fourth.
 */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  expenseEntry,
  expenseVoidEntry,
  goodsReceiptEntry,
  UnbalancedRuleError,
  writeOffEntry,
  type GoodsReceiptDocument,
  type ProposedLine,
} from '../src/posting/rules.js';

const LOC = '018f0000-0000-8000-8000-00000000a001';
const SUPPLIER = '018f0000-0000-8000-8000-00000000b001';
const CEMENT = '018f0000-0000-8000-8000-00000000c001';
const STEEL = '018f0000-0000-8000-8000-00000000c002';

function receipt(over: Partial<GoodsReceiptDocument> = {}): GoodsReceiptDocument {
  return {
    receiptId: '018f0000-0000-8000-8000-00000000d001',
    locationId: LOC,
    businessDate: '2027-01-05',
    supplierId: SUPPLIER,
    lines: [{ productCategoryId: CEMENT, stocked: true, netMinor: 100_000n, stockValueMinor: 100_000n }],
    taxes: [],
    ...over,
  };
}

function sum(lines: readonly ProposedLine[], role: string, side: 'dr' | 'cr'): bigint {
  return lines
    .filter((l) => l.role === role)
    .reduce((a, l) => a + (side === 'dr' ? l.debitMinor : l.creditMinor), 0n);
}

describe('goods received — stock at cost, tax split by whether it can be reclaimed', () => {
  it('no tax: Dr INVENTORY / Cr GRNI at the receipt value, GRNI against the supplier', () => {
    const e = goodsReceiptEntry(receipt());
    expect(e.sourceKind).toBe('goods_receipt');
    expect(e.lines).toEqual([
      { role: 'INVENTORY', locationId: LOC, debitMinor: 100_000n, creditMinor: 0n, productCategoryId: CEMENT },
      {
        role: 'GRNI', locationId: LOC, debitMinor: 0n, creditMinor: 100_000n,
        counterpartyKind: 'supplier', counterpartyId: SUPPLIER,
      },
    ]);
  });

  it('deductible tax is an asset (INPUT_TAX), never part of the stock cost', () => {
    const e = goodsReceiptEntry(receipt({
      taxes: [
        { taxCode: 'GH.VAT.STD', taxMinor: 15_000n, inputDeductible: true },
        { taxCode: 'GH.NHIL', taxMinor: 2_500n, inputDeductible: true },
      ],
    }));
    expect(sum(e.lines, 'INVENTORY', 'dr')).toBe(100_000n);
    expect(sum(e.lines, 'INPUT_TAX', 'dr')).toBe(17_500n);
    expect(e.lines.filter((l) => l.role === 'INPUT_TAX').map((l) => l.memo)).toEqual(['GH.VAT.STD', 'GH.NHIL']);
    expect(sum(e.lines, 'GRNI', 'cr')).toBe(117_500n);
  });

  it('non-deductible tax is capitalised into stock, split by value, to the pesewa', () => {
    // 1 pesewa of tax over 3 equal lines cannot split evenly: largest
    // remainder hands it to exactly one bucket, and nothing is lost.
    const e = goodsReceiptEntry(receipt({
      lines: [
        { productCategoryId: CEMENT, stocked: true, netMinor: 30_000n, stockValueMinor: 30_000n },
        { productCategoryId: STEEL, stocked: true, netMinor: 70_000n, stockValueMinor: 70_000n },
      ],
      taxes: [{ taxCode: 'GH.LEVY', taxMinor: 1_001n, inputDeductible: false }],
    }));
    const inv = e.lines.filter((l) => l.role === 'INVENTORY');
    expect(inv.map((l) => [l.productCategoryId, l.debitMinor])).toEqual([
      [CEMENT, 30_300n],
      [STEEL, 70_701n],
    ]);
    expect(sum(e.lines, 'INPUT_TAX', 'dr')).toBe(0n);
    expect(sum(e.lines, 'GRNI', 'cr')).toBe(101_001n);
  });

  it('a short delivery: stock carries what entered, the difference is a PPV debit', () => {
    const e = goodsReceiptEntry(receipt({
      lines: [{ productCategoryId: CEMENT, stocked: true, netMinor: 45_000n, stockValueMinor: 44_976n }],
    }));
    expect(sum(e.lines, 'INVENTORY', 'dr')).toBe(44_976n);
    expect(sum(e.lines, 'PPV', 'dr')).toBe(24n);
    expect(sum(e.lines, 'GRNI', 'cr')).toBe(45_000n);
  });

  it('an over delivery: the difference is a PPV credit', () => {
    const e = goodsReceiptEntry(receipt({
      lines: [{ productCategoryId: CEMENT, stocked: true, netMinor: 45_000n, stockValueMinor: 45_010n }],
    }));
    expect(sum(e.lines, 'INVENTORY', 'dr')).toBe(45_010n);
    expect(sum(e.lines, 'PPV', 'cr')).toBe(10n);
    expect(sum(e.lines, 'GRNI', 'cr')).toBe(45_000n);
  });

  it('a non-stocked line is an expense when it arrives, never inventory', () => {
    const e = goodsReceiptEntry(receipt({
      lines: [
        { productCategoryId: CEMENT, stocked: true, netMinor: 50_000n, stockValueMinor: 50_000n },
        { productCategoryId: STEEL, stocked: false, netMinor: 8_000n, stockValueMinor: 0n },
      ],
    }));
    expect(sum(e.lines, 'INVENTORY', 'dr')).toBe(50_000n);
    expect(sum(e.lines, 'OPERATING_EXPENSE', 'dr')).toBe(8_000n);
    expect(sum(e.lines, 'GRNI', 'cr')).toBe(58_000n);
  });

  it('free goods with no tax are refused by name — there is nothing to post', () => {
    expect(() =>
      goodsReceiptEntry(receipt({ lines: [{ stocked: true, netMinor: 0n, stockValueMinor: 0n }] })),
    ).toThrow(UnbalancedRuleError);
  });

  it('PROPERTY: every receipt balances, GRNI = invoiced + tax, nothing is created or lost', () => {
    const line = fc.record({
      cat: fc.constantFrom(CEMENT, STEEL, undefined),
      stocked: fc.boolean(),
      net: fc.bigInt({ min: 0n, max: 10_000_000n }),
      drift: fc.bigInt({ min: -500n, max: 500n }),
    });
    const tax = fc.record({
      code: fc.constantFrom('A', 'B', 'C'),
      amount: fc.bigInt({ min: 1n, max: 2_000_000n }),
      deductible: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(line, { minLength: 1, maxLength: 6 }), fc.uniqueArray(tax, { selector: (t) => t.code, maxLength: 3 }), (ls, ts) => {
        const lines = ls.map((l) => {
          const stock = l.net + l.drift < 0n ? 0n : l.net + l.drift;
          return { productCategoryId: l.cat, stocked: l.stocked, netMinor: l.net, stockValueMinor: l.stocked ? stock : 0n };
        });
        const taxes = ts.map((t) => ({ taxCode: t.code, taxMinor: t.amount, inputDeductible: t.deductible }));
        const netTotal = lines.reduce((a, l) => a + l.netMinor, 0n);
        const taxTotal = taxes.reduce((a, t) => a + t.taxMinor, 0n);
        const stockTotal = lines.reduce((a, l) => a + l.stockValueMinor, 0n);
        if (netTotal === 0n && taxTotal === 0n && stockTotal === 0n) return;
        const e = goodsReceiptEntry(receipt({ lines, taxes }));
        let dr = 0n;
        let cr = 0n;
        for (const l of e.lines) {
          dr += l.debitMinor;
          cr += l.creditMinor;
        }
        expect(dr).toBe(cr);
        expect(sum(e.lines, 'GRNI', 'cr')).toBe(netTotal + taxTotal);
        expect(sum(e.lines, 'INPUT_TAX', 'dr')).toBe(
          taxes.filter((t) => t.inputDeductible).reduce((a, t) => a + t.taxMinor, 0n),
        );
      }),
    );
  });
});

describe('expenses — the category picks the account, the payment picks the cash account', () => {
  const base = {
    expenseId: '018f0000-0000-8000-8000-00000000e001',
    locationId: LOC,
    businessDate: '2027-01-10',
    expenseCategoryId: '018f0000-0000-8000-8000-00000000e0ca',
    amountMinor: 250_00n,
  };

  it.each([
    ['CASH', 'TILL_CASH'],
    ['BANK', 'BANK'],
    ['MOBILE_MONEY', 'MOMO_WALLET'],
  ] as const)('paid from %s credits %s', (paidFrom, role) => {
    const e = expenseEntry({ ...base, paidFrom });
    expect(e.lines).toEqual([
      {
        role: 'OPERATING_EXPENSE', locationId: LOC, debitMinor: 250_00n, creditMinor: 0n,
        expenseCategoryId: base.expenseCategoryId,
      },
      { role, locationId: LOC, debitMinor: 0n, creditMinor: 250_00n },
    ]);
  });

  it('paid from OTHER is refused, never guessed into an account', () => {
    expect(() => expenseEntry({ ...base, paidFrom: 'OTHER' })).toThrow(/cannot tell which account/);
  });

  it('a void is the expense with its sides swapped, dated as the expense, so the pair nets to zero', () => {
    const exp = expenseEntry({ ...base, paidFrom: 'BANK' });
    const v = expenseVoidEntry('018f0000-0000-8000-8000-00000000e00f', { ...base, paidFrom: 'BANK' });
    expect(v.sourceKind).toBe('expense_void');
    expect(v.documentDate).toBe(base.businessDate);
    for (const role of ['OPERATING_EXPENSE', 'BANK']) {
      const net = [...exp.lines, ...v.lines]
        .filter((l) => l.role === role)
        .reduce((a, l) => a + l.debitMinor - l.creditMinor, 0n);
      expect(net, role).toBe(0n);
    }
  });
});

describe('write-offs — clear the receivable where it was raised', () => {
  it('Dr BAD_DEBT_EXPENSE / Cr AR_TRADE at the obligation location, against the customer', () => {
    const e = writeOffEntry({
      creditEntryId: '018f0000-0000-8000-8000-00000000f001',
      obligationLocationId: LOC,
      businessDate: '2027-02-01',
      customerId: '018f0000-0000-8000-8000-0000000c0de0',
      amountMinor: 12_345n,
    });
    expect(e.sourceKind).toBe('credit_write_off');
    expect(e.lines).toEqual([
      { role: 'BAD_DEBT_EXPENSE', locationId: LOC, debitMinor: 12_345n, creditMinor: 0n },
      {
        role: 'AR_TRADE', locationId: LOC, debitMinor: 0n, creditMinor: 12_345n,
        counterpartyKind: 'customer', counterpartyId: '018f0000-0000-8000-8000-0000000c0de0',
      },
    ]);
  });

  it('refuses a non-positive amount', () => {
    expect(() =>
      writeOffEntry({
        creditEntryId: '018f0000-0000-8000-8000-00000000f002', obligationLocationId: LOC,
        businessDate: '2027-02-01', customerId: SUPPLIER, amountMinor: 0n,
      }),
    ).toThrow(UnbalancedRuleError);
  });
});
